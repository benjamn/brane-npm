/**
 * `POST /api/search`, as a function of the database, the embedder and the
 * indexer, out of the server's closure so the suite can drive it
 * (`src/test/search-route.test.ts`).
 */

import type Database from "better-sqlite3";
import { initMemorySchema, searchHybrid, type SearchResult } from "../memory/storage.js";
import { narrativeMatchRanges } from "../memory/match-ranges.js";
import { hitEvents, searchAround } from "../memory/search-around.js";
import type { RouteAnswer } from "./gated-routes.js";

export interface SearchDeps {
  embed(text: string): Promise<Float32Array>;
  /** Index what a narrative has pending (`indexingQueue`). Absent while the
   *  indexer is off. */
  catchUp?(nid: string): Promise<unknown>;
  /** The narratives with an agent connected now. */
  connected(): Set<string>;
}

export async function searchRoute(
  db: Database.Database,
  body: { query?: string; limit?: number; brane_ids?: string[]; focus?: unknown },
  deps: SearchDeps,
): Promise<RouteAnswer> {
  const { query, limit = 10, brane_ids, focus } = body;
  if (!query) return { status: 400, body: { error: "query is required" } };
  const known = (id: string) => db.prepare("SELECT * FROM narratives WHERE id = ?").get(id) as { id: string } | undefined;
  if (focus !== undefined && !(typeof focus === "string" && known(focus))) {
    return { status: 404, body: { error: "no such narrative to search from" } };
  }

  initMemorySchema(db);

  // Searching from inside a narrative, its latest messages count. A failure
  // here costs freshness, not the search.
  if (focus) {
    await deps.catchUp?.(focus as string).catch((err) => {
      console.error(`indexing ${focus} before a search failed:`, err);
    });
  }

  const queryVector = await deps.embed(query);
  // With `focus`, the answer comes in two lists instead of one.
  const around = focus ? searchAround(db, queryVector, query, limit, focus as string, brane_ids) : null;
  const results = around
    ? [...around.here, ...around.elsewhere]
    : searchHybrid(db, queryVector, query, limit, brane_ids);
  // Where each hit matched, so the app can mark it in the snippet. The MCP
  // tool leaves these out: an agent reads the whole content anyway.
  const matches = narrativeMatchRanges(db, query, results);
  const events = hitEvents(db, results);
  const toHit = (r: SearchResult) => ({
    narrative_id: r.narrative_id,
    seq: r.seq,
    content: r.content,
    score: Math.round(r.score * 100) / 100,
    matches: matches.get(`${r.narrative_id}:${r.seq}`) ?? [],
    ...events.get(`${r.narrative_id}:${r.seq}`),
  });

  const connected = deps.connected();
  return {
    status: 200,
    body: {
      query,
      ...(around
        ? { here: around.here.map(toHit), elsewhere: around.elsewhere.map(toHit) }
        : { results: results.map(toHit) }),
      narratives: [...new Set(results.map((r) => r.narrative_id))]
        .map(known)
        .filter((n) => n !== undefined)
        .map((n) => ({ ...n, mcp_connected: connected.has(n.id) })),
    },
  };
}
