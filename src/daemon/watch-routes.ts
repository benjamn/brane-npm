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
 * The daemon also keeps every running watch's deadline, and notices when a
 * watch's process has gone: the request it holds open drops and is not
 * dialled again within `WATCH_LOST_GRACE_MS`. Either way the watch still
 * ends, and still wakes its agent.
 */

import type Database from "better-sqlite3";
import { appendEvent, type NarrativeEvent } from "../db/events.js";
import { recordToolUse, type ToolUseRow } from "../db/tool-uses.js";
import {
  armWatch,
  muteWatch,
  noteWake,
  resumedAs,
  validateWake,
  watchArgv,
  watchMutedText,
  watchWakeText,
  DEFAULT_MAX_WAKES_PER_HOUR,
  WATCH_LOST_GRACE_MS,
  type WatchWake,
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
  type ArmWatchOpts,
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
  /** `watch.max_wakes_per_hour`: the cap past which an ongoing watch is
   *  muted. */
  maxWakesPerHour?(): number;
  /** `WATCH_LOST_GRACE_MS`, shorter in tests. */
  lostGraceMs?: number;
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
  private holds = new Map<number, Set<(answer: RouteAnswer) => void>>();
  private timers = new Map<number, NodeJS.Timeout>();
  /** Running watches whose process holds no line open just now. */
  private closed = false;
  private lostTimers = new Map<number, NodeJS.Timeout>();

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
    for (const row of runningWatches(this.db)) {
      this.schedule(row);
      // Its process re-dials within seconds if it outlived the daemon's
      // restart; after a reboot there is nobody to.
      this.outOfTouch(row.id);
    }
  }

  /** Shutdown, and tests: clear every timer, and answer every held line
   *  with a 503, which sends its process to dial the next daemon. Left
   *  open, a held request keeps this daemon from exiting, and its process
   *  attached to a daemon that is on its way out. */
  close(): void {
    this.closed = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const t of this.lostTimers.values()) clearTimeout(t);
    this.lostTimers.clear();
    const holds = [...this.holds.values()];
    this.holds.clear();
    for (const set of holds) for (const cb of set) cb({ status: 503, body: { error: "The daemon is shutting down" } });
  }

  /** A watch's process holds no line open: unless it dials again within the
   *  grace, the watch is `lost`. */
  private outOfTouch(id: number): void {
    if (this.lostTimers.has(id)) return;
    const grace = this.deps.lostGraceMs ?? WATCH_LOST_GRACE_MS;
    const since = this.now();
    const wait = (): void => {
      const due = Date.now() + grace;
      const timer = setTimeout(() => {
        this.lostTimers.delete(id);
        // Fired long after it was due: this machine was asleep, and so was
        // the watch's process. Give it the whole grace again, awake.
        if (Date.now() - due > 10_000) return wait();
        try {
          this.finish(id, { kind: "lost", by: "daemon", now: since });
        } catch (err) {
          console.error(`[watch] ${id}: recording that it was lost failed, retrying: ${err}`);
          wait();
        }
      }, grace);
      timer.unref?.();
      this.lostTimers.set(id, timer);
    };
    wait();
  }

  private inTouch(id: number): void {
    const timer = this.lostTimers.get(id);
    if (timer) clearTimeout(timer);
    this.lostTimers.delete(id);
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
    if (body.resume !== undefined) return this.resume(caller, body.resume);
    const valid = validateArm({
      command: body.command,
      label: body.label,
      until: body.until,
      fail: body.fail,
      timeoutMs: body.timeout_ms,
      ongoing: body.ongoing,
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

    return this.begin({
      narrativeId,
      armedBy,
      command: valid.command,
      label: valid.label,
      until: valid.until,
      fail: valid.fail,
      timeoutMs: valid.timeoutMs,
      ongoing: valid.ongoing,
      cwd: typeof body.cwd === "string" && body.cwd.startsWith("/") && body.cwd.length <= 4096 ? body.cwd : null,
    });
  }

  /** `brane watch resume <id>`: a new watch with an ended one's command,
   *  directory and options. An ongoing one also starts from the line the
   *  old one last woke on, so it wakes at once if the output has changed
   *  since and stays quiet if it has not. It stays its arming agent's,
   *  whoever resumes it. */
  private resume(caller: WatchCaller, rawId: unknown): RouteAnswer {
    if (typeof rawId !== "number" || !Number.isInteger(rawId)) return { status: 400, body: { error: "resume must be a watch id" } };
    const old = readWatch(this.db, rawId);
    if (!old) return { status: 404, body: { error: `No watch ${rawId}` } };
    if (caller.kind === "agent" && old.armed_by !== caller.ownerNid) {
      return { status: 403, body: { error: "That watch was not armed by this narrative; an agent may resume only its own" } };
    }
    if (old.ended_at === null) return { status: 409, body: { error: `watch ${old.id} is still running` } };
    const successor = resumedAs(this.db, old.id);
    if (successor !== null) return { status: 409, body: { error: `watch ${old.id} was already resumed, as watch ${successor}` } };
    return this.begin({
      narrativeId: old.narrative_id,
      armedBy: old.armed_by,
      command: watchArgv(old),
      label: old.label,
      until: old.until_re,
      fail: old.fail_re,
      timeoutMs: old.timeout_ms,
      ongoing: old.ongoing === 1,
      cwd: old.cwd,
      resumedFrom: old.id,
      lastWoke: old.last_woke,
    });
  }

  /** Write a watch that has been checked, and answer with what its process
   *  needs to run it. */
  private begin(opts: Omit<ArmWatchOpts, "logDir" | "maxRunning" | "now">): RouteAnswer {
    const { narrativeId, armedBy } = opts;
    const armed = armWatch(this.db, {
      ...opts,
      logDir: this.deps.logDir,
      maxRunning: this.deps.maxRunning(),
      now: this.now(),
    });
    if ("error" in armed) return { status: armed.status, body: { error: armed.error } };
    const { row, secret } = armed;
    this.writeRow(row, null);
    this.schedule(row);
    this.outOfTouch(row.id);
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
        command: watchArgv(row),
        ...(row.label ? { label: row.label } : {}),
        ...(row.until_re ? { until: row.until_re } : {}),
        ...(row.fail_re ? { fail: row.fail_re } : {}),
        ...(row.cwd ? { cwd: row.cwd } : {}),
        ...(row.ongoing ? { ongoing: true } : {}),
        ...(row.last_woke !== null ? { last_woke: row.last_woke } : {}),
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

  /** `POST /api/watches/:id/wake`, from an ongoing watch's process: new
   *  output, written as a `watch` event while the watch runs on. */
  wake(id: number, secret: string, body: Record<string, unknown>): RouteAnswer {
    const row = runningWatchBySecret(this.db, id, secret);
    if (!row) return this.lateOrRefused(id, secret);
    if (!row.ongoing) return { status: 400, body: { error: "Only a watch armed with --ongoing wakes before it ends" } };
    const wake = validateWake(body);
    if (!wake) return { status: 400, body: { error: "a wake is { batch, lines: [{ n, text }], last, dropped? }" } };
    let event: NarrativeEvent | null;
    try {
      event = this.db.transaction(() => this.appendWake(id, wake))();
    } catch (err) {
      console.error(`[watch] ${id}: recording its output failed: ${err}`);
      return { status: 500, body: { error: "Could not record the wake; report it again" } };
    }
    if (event) this.announce(row, event);
    return { status: 200, body: { ok: true, muted: readWatch(this.db, id)!.muted_at !== null } };
  }

  /** Inside a transaction: one wake's event, or the notice that the watch is
   *  now muted. Null when there is nothing to write: the batch is one
   *  already written (its answer was lost and the process sent it again),
   *  or the watch is muted. */
  private appendWake(id: number, wake: WatchWake): NarrativeEvent | null {
    const row = readWatch(this.db, id)!;
    if (wake.batch <= row.wakes || row.muted_at !== null) return null;
    const source = watchSource(id);
    const cap = this.deps.maxWakesPerHour?.() ?? DEFAULT_MAX_WAKES_PER_HOUR;
    const { n } = this.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE narrative_id = ? AND type = 'watch' AND source = ? AND time > ?")
      .get(row.narrative_id, source, Date.now() - 3_600_000) as { n: number };
    const muted = n >= cap;
    if (muted) muteWatch(this.db, id, this.now());
    else noteWake(this.db, id, wake.batch, wake.last);
    return appendEvent(this.db, row.narrative_id, "watch", {
      content: muted ? watchMutedText(row, cap) : watchWakeText(row, wake),
      source,
      meta: {
        watch: {
          id,
          ...(row.label ? { label: row.label } : {}),
          ongoing: true,
          ...(muted ? { muted: true } : { wake: wake.batch, lines: wake.lines, ...(wake.dropped ? { dropped: wake.dropped } : {}) }),
          ...(row.log_path ? { log: row.log_path } : {}),
          armed_by: row.armed_by,
        },
      } as Record<string, unknown>,
    });
  }

  /** Wake whoever listens, after the commit: what wakes must never undo it.
   *  A listen that misses this finds the event on the 500 ms poller. */
  private announce(row: WatchRow, event: NarrativeEvent): void {
    try {
      this.deps.announce(row.narrative_id, event, watchSource(row.id));
    } catch (err) {
      console.error(`[watch] ${row.id}: waking ${row.narrative_id} failed: ${err}`);
    }
  }

  /** `POST /api/watches/:id/finish`, from the watch's process. */
  report(id: number, secret: string, body: Record<string, unknown>): RouteAnswer {
    const row = runningWatchBySecret(this.db, id, secret);
    if (!row) return this.lateOrRefused(id, secret);
    const kind = body.end;
    // `stopped` and `lost` are the daemon's to write: it stopped the watch,
    // or it is the one left to say the process is gone.
    if (typeof kind !== "string" || kind === "stopped" || kind === "lost" || !(WATCH_END_KINDS as readonly string[]).includes(kind)) {
      return { status: 400, body: { error: "end must be one of exit, until, fail, timeout, interrupted, error" } };
    }
    // A failure verdict only a `--fail` the watch was armed with can give.
    if (kind === "fail" && !row.fail_re) return { status: 400, body: { error: "end fail needs a watch armed with --fail" } };
    const exitCode = typeof body.exit_code === "number" && Number.isInteger(body.exit_code) ? body.exit_code : null;
    const signal = typeof body.signal === "string" ? body.signal.slice(0, 20) : null;
    const lastLine = typeof body.last_line === "string" && body.last_line !== "" ? body.last_line : null;
    const tail = typeof body.tail === "string" ? clipTail(body.tail) : undefined;
    const excerpt = validateExcerpt(body.excerpt);
    // New output an ongoing watch had not reported yet when it ended:
    // written with the end, in order, so nothing is lost between them.
    const wakes = row.ongoing && Array.isArray(body.wakes)
      ? body.wakes.slice(-2).map(validateWake).filter((w): w is WatchWake => w !== null)
      : [];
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
      ended = this.finish(id, { kind: kind as WatchEndKind, exitCode, signal, lastLine, excerpt, now: endedAt }, tail, wakes);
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
    const cb = respond;
    set.add(cb);
    this.inTouch(id);
    return () => {
      set!.delete(cb);
      if (set!.size === 0 && this.holds.get(id) === set) {
        this.holds.delete(id);
        // Not while shutting down: the socket closes because the daemon is.
        if (!this.closed && readWatch(this.db, id)?.ended_at === null) this.outOfTouch(id);
      }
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
  private finish(id: number, end: WatchEnd, tail?: string, wakes: readonly WatchWake[] = []): WatchRow | null {
    const source = watchSource(id);
    const written = this.db.transaction(() => {
      const ended = endWatch(this.db, id, { ...end, now: end.now ?? this.now() });
      if (!ended) return null;
      const before = wakes.map((w) => this.appendWake(id, w)).filter((e): e is NarrativeEvent => e !== null);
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
      return { toolUse, events: [...before, event], event };
    })();
    if (!written) return null;
    const { toolUse, events, event } = written;
    this.inTouch(id);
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
    for (const e of events) this.announce(final, e);
    console.log(`[watch] ${id} ended (${final.end_kind}) in ${final.narrative_id}:${event.seq}`);
    const holds = this.holds.get(id);
    if (holds) {
      this.holds.delete(id);
      const answer: RouteAnswer = { status: 200, body: { ended: true, end: final.end_kind, by: final.ended_by } satisfies WatchEndedAnswer };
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

