/**
 * Search from inside one narrative: its own hits, and everyone else's.
 *
 * The app's 🔬 Search in a narrative's 🦠 menu asks one question of two
 * places, and the reader wants them apart: "where did *we* say this" first,
 * then "where else was it said". They are two searches rather than one split
 * in half, because one narrative is a sliver of the archive and its hits
 * would rarely survive a cut made across all of it (docs/memory-search.md,
 * "Searching Within a Few Narratives").
 */
import type Database from "better-sqlite3";
import { searchHybrid, type SearchResult } from "./storage.js";

export interface AroundResults {
  /** Hits in the focus narrative. */
  here: SearchResult[];
  /** Hits in every other narrative searched; never one in the focus. */
  elsewhere: SearchResult[];
}

export function searchAround(
  db: Database.Database,
  queryVector: Float32Array,
  query: string,
  limit: number,
  focus: string,
  /** Where "elsewhere" is. Defaults to the focus narrative's own brane. */
  braneIds?: string[],
): AroundResults {
  const branes = braneIds && braneIds.length > 0 ? braneIds : braneOf(db, focus);
  return {
    here: searchHybrid(db, queryVector, query, limit, undefined, new Set([focus])),
    elsewhere: searchHybrid(db, queryVector, query, limit, branes, undefined, focus),
  };
}

function braneOf(db: Database.Database, nid: string): string[] | undefined {
  const row = db.prepare("SELECT brane_id FROM narratives WHERE id = ?").get(nid) as
    | { brane_id: string | null }
    | undefined;
  return row?.brane_id ? [row.brane_id] : undefined;
}

export interface HitEvent {
  time: number;
  type: string;
  source: string | null;
}

/** When each hit was said and by whom, keyed `${narrative_id}:${seq}`. */
export function hitEvents(
  db: Database.Database,
  hits: ReadonlyArray<{ narrative_id: string; seq: number }>,
): Map<string, HitEvent> {
  const stmt = db.prepare("SELECT time, type, source FROM events WHERE narrative_id = ? AND seq = ?");
  const found = new Map<string, HitEvent>();
  for (const h of hits) {
    const row = stmt.get(h.narrative_id, h.seq) as HitEvent | undefined;
    if (row) found.set(`${h.narrative_id}:${h.seq}`, row);
  }
  return found;
}
