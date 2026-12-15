/**
 * The daemon's side of `brane watch` (docs/watch.md), as a class over the
 * database and a few callbacks into the server, so the suite can drive it
 * without a daemon (`src/test/watch.test.ts`).
 *
 * Two kinds of caller reach it:
 *
 * - **Who arms, lists and stops**, with an ordinary credential. An agent's
 *   token arms a watch in its own narrative only, and lists and stops only
 *   the watches it armed. This machine's shell (no token) must name the
 *   narrative with `into`, and may list and stop any. A device token is
 *   refused: a phone cannot run the command, and stopping one is left to
 *   the shell in v1.
 * - **The watch's own process**, with the secret arming handed it (see
 *   src/db/watches.ts): it reports output, reports the end, and holds a
 *   request open that the daemon answers when the watch is ended by anyone
 *   else, so a stop reaches the process without polling and without the
 *   daemon ever signalling a pid that may since have been reused.
 *
 * The daemon also keeps every running watch's deadline, so a watch whose
 * process died with its pane still ends, as a timeout, and still wakes its
 * agent.
 */

import type Database from "better-sqlite3";
import { appendEvent, type NarrativeEvent } from "../db/events.js";
import { recordToolUse, type ToolUseRow } from "../db/tool-uses.js";
import {
  armWatch,
  clipTail,
  endWatch,
  readWatch,
  recentWatches,
  runningWatchBySecret,
  quotedLines,
  runningWatches,
  setWatchEventSeq,
  validateExcerpt,
  validateArm,
  watchEndLine,
  watchEventText,
  watchSecretMatches,
  watchSource,
  watchSummary,
  watchToolUseInput,
  watchToolUseKey,
  watchToolUseStatus,
  WATCH_DEADLINE_GRACE_MS,
  WATCH_END_KINDS,
  type WatchEnd,
  type WatchEndKind,
  type WatchRow,
} from "../db/watches.js";
import type { RouteAnswer } from "./gated-routes.js";
import type { TokenKind } from "./token-ring.js";

/** Who is asking, as the bearer check left them. */
export interface WatchCaller {
  kind: TokenKind;
  /** For an agent's token, its narrative. */
  ownerNid?: string | null;
}

/** What the watch's process is told when the daemon ends its watch: by a
 *  stop, or at the deadline. Also the answer to a report that arrives
 *  after its watch has ended. */
export interface WatchEndedAnswer {
  ended: true;
  end: WatchEndKind | null;
  by?: string | null;
}

export interface WatchHubDeps {
  /** Queue a `tool_uses` row for the app (server.ts `pushToolUse`). */
  pushToolUse(row: ToolUseRow): void;
  /** Wake whoever listens on this narrative, after an append. */
  announce(nid: string, event: NarrativeEvent, source: string): void;
  /** Where full output goes: `<logDir>/<id>.log`. */
  logDir: string;
  /** `watch.enabled` and `watch.max_running`, read per arming so a change
   *  takes effect without a restart. */
  enabled(): boolean;
  maxRunning(): number;
  now?(): number;
}

export const WATCH_DISABLED = "Watches are switched off on this daemon (brane config watch.enabled true switches them on)";
export const WATCH_DEVICE_REFUSAL =
  "A watch runs a command in a shell on this machine: arm, list and stop watches with `brane watch` from the shell, or ask the agent that armed one";
const WATCH_NOT_YOURS = "That watch was not armed by this narrative; an agent may stop only its own";

function narrativeExists(db: Database.Database, nid: string): boolean {
  return db.prepare("SELECT 1 FROM narratives WHERE id = ?").get(nid) !== undefined;
}

export class WatchHub {
  private holds = new Map<number, Set<(answer: WatchEndedAnswer) => void>>();
  private timers = new Map<number, NodeJS.Timeout>();

  constructor(
    private db: Database.Database,
    private deps: WatchHubDeps,
  ) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Schedule the deadline of every running watch, ending at once any whose
   *  deadline passed while the daemon was down. Called at startup. */
  start(): void {
    for (const row of runningWatches(this.db)) this.schedule(row);
  }

  /** Clear every timer (shutdown, and tests). Holds are left to their
   *  sockets, which close with the server. */
  close(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  private schedule(row: WatchRow, retryInMs?: number): void {
    const fireAt = row.deadline_at + WATCH_DEADLINE_GRACE_MS;
    const delay = retryInMs ?? Math.max(0, fireAt - this.now());
    // setTimeout overflows past 2^31-1 ms (about 24.8 days); a week fits.
    const timer = setTimeout(() => {
      this.timers.delete(row.id);
      try {
        this.finish(row.id, { kind: "timeout", by: "daemon" });
      } catch (err) {
        // Nothing was written (the end is one transaction), so the watch is
        // still running: try again rather than leave its agent unwoken, and
        // never let a throw out of a timer, where nothing would catch it.
        console.error(`[watch] ${row.id}: ending it at its deadline failed, retrying in a minute: ${err}`);
        this.schedule(row, 60_000);
      }
    }, delay);
    timer.unref?.();
    this.timers.set(row.id, timer);
  }

  /** `POST /api/watches`. */
  arm(caller: WatchCaller, body: Record<string, unknown>): RouteAnswer {
    if (caller.kind === "device") return { status: 403, body: { error: WATCH_DEVICE_REFUSAL } };
    if (!this.deps.enabled()) return { status: 403, body: { error: WATCH_DISABLED } };
    const valid = validateArm({
      command: body.command,
      label: body.label,
      until: body.until,
      fail: body.fail,
      timeoutMs: body.timeout_ms,
    });
    if ("error" in valid) return { status: 400, body: { error: valid.error } };

    const into = typeof body.into === "string" && body.into !== "" ? body.into : null;
    let narrativeId: string;
    let armedBy: string;
    if (caller.kind === "agent") {
      const own = caller.ownerNid;
      if (!own) return { status: 403, body: { error: "This agent token is bound to no narrative" } };
      // An agent's watch lands in its own narrative and nowhere else: aimed
      // at another, it would wake that agent with text no model had read.
      if (into !== null && into !== "self" && into !== own) {
        return {
          status: 403,
          body: {
            error: `An agent's watch lands in its own narrative (${own}). To tell another narrative, narrate or mention after your watch wakes you`,
          },
        };
      }
      narrativeId = own;
      armedBy = own;
    } else {
      // This machine's shell has no narrative of its own.
      if (into === null || into === "self") {
        return { status: 400, body: { error: "From the shell, name the narrative the watch wakes: brane watch --into <nid> -- <command…>" } };
      }
      narrativeId = into;
      armedBy = "operator";
    }
    if (!narrativeExists(this.db, narrativeId)) return { status: 404, body: { error: `No narrative ${narrativeId}` } };

    const armed = armWatch(this.db, {
      narrativeId,
      armedBy,
      command: valid.command,
      label: valid.label,
      until: valid.until,
      fail: valid.fail,
      timeoutMs: valid.timeoutMs,
      logDir: this.deps.logDir,
      maxRunning: this.deps.maxRunning(),
      now: this.now(),
    });
    if ("error" in armed) return { status: armed.status, body: { error: armed.error } };
    const { row, secret } = armed;
    this.writeRow(row, null);
    this.schedule(row);
    console.log(`[watch] ${row.id} armed by ${armedBy} in ${narrativeId}: ${watchSummary(row).command}`);
    return {
      status: 200,
      body: {
        id: row.id,
        secret,
        narrative: narrativeId,
        log: row.log_path,
        deadline_at: row.deadline_at,
        timeout_ms: row.timeout_ms,
      },
    };
  }

  /** `GET /api/watches`: an agent sees the watches it armed or that land in
   *  its narrative; the shell sees all. Running ones, and the most recent. */
  list(caller: WatchCaller): RouteAnswer {
    if (caller.kind === "device") return { status: 403, body: { error: WATCH_DEVICE_REFUSAL } };
    const nid = caller.kind === "agent" ? caller.ownerNid ?? "" : undefined;
    return {
      status: 200,
      body: {
        running: runningWatches(this.db, nid).map(watchSummary),
        recent: recentWatches(this.db, { nid, limit: 10 })
          .filter((w) => w.ended_at !== null)
          .map(watchSummary),
      },
    };
  }

  /** `GET /api/watches/:id`: one watch, running or ended, as `list` shows
   *  it, its log's path included (`brane watch log`). An agent sees the
   *  watches `list` would show it; the shell sees any. */
  show(caller: WatchCaller, id: number): RouteAnswer {
    if (caller.kind === "device") return { status: 403, body: { error: WATCH_DEVICE_REFUSAL } };
    const row = readWatch(this.db, id);
    if (!row) return { status: 404, body: { error: `No watch ${id}` } };
    if (caller.kind === "agent" && row.armed_by !== caller.ownerNid && row.narrative_id !== caller.ownerNid) {
      return { status: 403, body: { error: "That watch neither was armed by nor lands in this narrative" } };
    }
    return { status: 200, body: { watch: watchSummary(row) } };
  }

  /** `POST /api/watches/:id/stop`. */
  stop(caller: WatchCaller, id: number): RouteAnswer {
    if (caller.kind === "device") return { status: 403, body: { error: WATCH_DEVICE_REFUSAL } };
    const row = readWatch(this.db, id);
    if (!row) return { status: 404, body: { error: `No watch ${id}` } };
    const by = caller.kind === "agent" ? caller.ownerNid ?? "?" : "operator";
    if (caller.kind === "agent" && row.armed_by !== caller.ownerNid) return { status: 403, body: { error: WATCH_NOT_YOURS } };
    if (row.ended_at !== null) return { status: 409, body: { error: `watch ${id} already ended (${row.end_kind})`, watch: watchSummary(row) } };
    let ended: WatchRow | null;
    try {
      ended = this.finish(id, { kind: "stopped", by });
    } catch (err) {
      console.error(`[watch] ${id}: stopping it failed: ${err}`);
      return { status: 500, body: { error: `Could not stop watch ${id}; it is still running. Try again` } };
    }
    if (!ended) return { status: 409, body: { error: `watch ${id} already ended` } };
    return { status: 200, body: { watch: watchSummary(ended) } };
  }

  /** `POST /api/watches/:id/output`, from the watch's process: the rolling
   *  tail, which replaces the row's output. */
  output(id: number, secret: string, body: Record<string, unknown>): RouteAnswer {
    const row = runningWatchBySecret(this.db, id, secret);
    if (!row) return this.lateOrRefused(id, secret);
    if (typeof body.tail !== "string") return { status: 400, body: { error: "tail must be a string" } };
    this.writeRow(row, clipTail(body.tail));
    return { status: 200, body: { ok: true } };
  }

  /** `POST /api/watches/:id/finish`, from the watch's process. */
  report(id: number, secret: string, body: Record<string, unknown>): RouteAnswer {
    const row = runningWatchBySecret(this.db, id, secret);
    if (!row) return this.lateOrRefused(id, secret);
    const kind = body.end;
    // `stopped` is the daemon's to write: it is who stopped it.
    if (typeof kind !== "string" || kind === "stopped" || !(WATCH_END_KINDS as readonly string[]).includes(kind)) {
      return { status: 400, body: { error: "end must be one of exit, until, fail, timeout, interrupted, error" } };
    }
    // A failure verdict only a `--fail` the watch was armed with can give.
    if (kind === "fail" && !row.fail_re) return { status: 400, body: { error: "end fail needs a watch armed with --fail" } };
    const exitCode = typeof body.exit_code === "number" && Number.isInteger(body.exit_code) ? body.exit_code : null;
    const signal = typeof body.signal === "string" ? body.signal.slice(0, 20) : null;
    const lastLine = typeof body.last_line === "string" && body.last_line !== "" ? body.last_line : null;
    const tail = typeof body.tail === "string" ? clipTail(body.tail) : undefined;
    const excerpt = validateExcerpt(body.excerpt);
    // When the command ended, by the process's clock (this machine's): a
    // report that waited out a daemon restart still says how long the
    // command ran, not how long the daemon was away. Kept between arming
    // and now.
    const now = this.now();
    const endedAt =
      typeof body.ended_at === "number" && Number.isFinite(body.ended_at) && body.ended_at >= row.armed_at && body.ended_at <= now
        ? Math.round(body.ended_at)
        : now;
    let ended: WatchRow | null;
    try {
      ended = this.finish(id, { kind: kind as WatchEndKind, exitCode, signal, lastLine, excerpt, now: endedAt }, tail);
    } catch (err) {
      // Nothing was written; a 5xx tells the process to report again.
      console.error(`[watch] ${id}: recording its end failed: ${err}`);
      return { status: 500, body: { error: "Could not record the watch's end; report it again" } };
    }
    if (!ended) return this.lateOrRefused(id, secret);
    return { status: 200, body: { watch: watchSummary(ended) } };
  }

  /** `GET /api/watches/:id/hold`, from the watch's process: answered when
   *  the watch is ended by anyone else, or at once if it already has been.
   *  `respond` is called at most once; the returned function withdraws the
   *  hold (the request closed). Returns null when the hold is refused, with
   *  the refusal already passed to `respond`. */
  hold(id: number, secret: string, respond: (answer: RouteAnswer) => void): (() => void) | null {
    const row = runningWatchBySecret(this.db, id, secret);
    if (!row) {
      respond(this.lateOrRefused(id, secret));
      return null;
    }
    let set = this.holds.get(id);
    if (!set) {
      set = new Set();
      this.holds.set(id, set);
    }
    const cb = (answer: WatchEndedAnswer) => respond({ status: 200, body: answer });
    set.add(cb);
    return () => {
      set!.delete(cb);
      if (set!.size === 0 && this.holds.get(id) === set) this.holds.delete(id);
    };
  }

  /** What a caller holding a watch's secret is told once it has ended, and
   *  what anyone else is told. */
  private lateOrRefused(id: number, secret: string): RouteAnswer {
    if (!watchSecretMatches(this.db, id, secret)) return { status: 403, body: { error: "Watch credentials refused" } };
    const row = readWatch(this.db, id)!;
    return { status: 410, body: { ended: true, end: row.end_kind, by: row.ended_by } satisfies WatchEndedAnswer };
  }

  /** Write (or rewrite) the watch's `tool_uses` row. `tail` replaces the
   *  output when given; null leaves it as it was. */
  private writeRow(row: WatchRow, tail: string | null | undefined): void {
    try {
      this.deps.pushToolUse(this.recordRow(row, tail));
    } catch (err) {
      console.error(`[watch] ${row.id}: writing its tool_uses row failed: ${err}`);
    }
  }

  private recordRow(row: WatchRow, tail: string | null | undefined): ToolUseRow {
    const { name, input } = watchToolUseInput(row);
    const status = watchToolUseStatus(row);
    return recordToolUse(this.db, row.narrative_id, {
      dedupKey: watchToolUseKey(row.id),
      name,
      input,
      status,
      ...(tail !== null && tail !== undefined ? { output: tail } : {}),
      ...(row.ended_at !== null ? { durationMs: row.ended_at - row.armed_at } : {}),
      ...(status === "failed" ? { error: watchEndLine(row) } : {}),
      source: "watch",
      startedAt: row.armed_at,
    });
  }

  /** End a watch, once: the row's final state, the event that wakes its
   *  narrative, and an answer to its process's hold. Null if it had already
   *  ended. The end, the row and the event are one transaction: a watch is
   *  never ended without the event that wakes its agent. Throws, having
   *  written nothing, if any of them fails. */
  private finish(id: number, end: WatchEnd, tail?: string): WatchRow | null {
    const source = watchSource(id);
    const written = this.db.transaction(() => {
      const ended = endWatch(this.db, id, { ...end, now: end.now ?? this.now() });
      if (!ended) return null;
      // The row first, so an agent woken by the event finds it final.
      const toolUse = this.recordRow(ended, tail);
      const quoted = quotedLines(ended);
      const event = appendEvent(this.db, ended.narrative_id, "watch", {
        content: watchEventText(ended),
        source,
        meta: {
          watch: {
            id,
            ...(ended.label ? { label: ended.label } : {}),
            end: ended.end_kind,
            ...(ended.exit_code !== null ? { exit_code: ended.exit_code } : {}),
            ...(ended.signal ? { signal: ended.signal } : {}),
            duration_ms: (ended.ended_at ?? ended.armed_at) - ended.armed_at,
            ...(ended.log_path ? { log: ended.log_path } : {}),
            armed_by: ended.armed_by,
            // The quoted lines, for an agent that reads JSON rather than
            // the markdown; `n` is the line in `brane watch log`.
            ...(quoted ? { lines: quoted.first ? [quoted.first, ...quoted.last] : quoted.last } : {}),
            ...(quoted?.logStoppedAt != null ? { log_stopped_at: quoted.logStoppedAt } : {}),
          },
        } as Record<string, unknown>,
      });
      setWatchEventSeq(this.db, id, event.seq);
      return { toolUse, event };
    })();
    if (!written) return null;
    const { toolUse, event } = written;
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    const final = readWatch(this.db, id)!;
    // After the commit: what pushes and wakes must never undo it.
    try {
      this.deps.pushToolUse(toolUse);
    } catch (err) {
      console.error(`[watch] ${id}: pushing its row failed: ${err}`);
    }
    try {
      this.deps.announce(final.narrative_id, event, source);
    } catch (err) {
      // The event is written; a listen that missed this wake finds it on the
      // 500 ms poller, so the end still stands and the hold is still answered.
      console.error(`[watch] ${id}: waking ${final.narrative_id} failed: ${err}`);
    }
    console.log(`[watch] ${id} ended (${final.end_kind}) in ${final.narrative_id}:${event.seq}`);
    const holds = this.holds.get(id);
    if (holds) {
      this.holds.delete(id);
      const answer: WatchEndedAnswer = { ended: true, end: final.end_kind, by: final.ended_by };
      for (const cb of holds) cb(answer);
    }
    return final;
  }
}

/** A watch id from a path segment, or null. */
export function parseWatchId(segment: string | undefined): number | null {
  if (!segment || !/^[1-9]\d{0,15}$/.test(segment)) return null;
  return Number(segment);
}

