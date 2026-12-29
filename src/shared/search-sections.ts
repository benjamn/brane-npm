/** How the search inside a narrative arranges its hits. Pure, so the suite can
 *  check it; `expo/components/NarrativeSearch.tsx` draws it. */

import { CANONICAL_TABS, type Tab } from "./view-url.js";
import { visiblePanes } from "./pane-layout.js";

export type HitOrder = "relevance" | "recent";

interface Hit {
  narrative_id: string;
  seq: number;
  /** Absent from a daemon older than the field. */
  time?: number;
}

/** Hits in the order asked for. Relevance is the order they came in: the
 *  daemon ranked them, and its scores are not re-sorted here because a
 *  rounded score ties where the ranking didn't. */
export function orderHits<T extends Hit>(hits: readonly T[], order: HitOrder): T[] {
  if (order === "relevance") return [...hits];
  return [...hits].sort((a, b) => (b.time ?? 0) - (a.time ?? 0) || b.seq - a.seq);
}

/** Hits gathered under their narratives. A narrative stands where its first
 *  hit did, so the best (or newest) hit still leads. */
export function groupHits<T extends Hit>(hits: readonly T[]): Array<{ nid: string; hits: T[] }> {
  const groups = new Map<string, T[]>();
  for (const h of hits) {
    const group = groups.get(h.narrative_id);
    if (group) group.push(h);
    else groups.set(h.narrative_id, [h]);
  }
  return [...groups].map(([nid, hs]) => ({ nid, hits: hs }));
}

/** The tab layout a narrative opens with when the link names a message and the
 *  layout is a remembered one. The message is in the chat, so the chat has to
 *  be showing: a narrative last left on its Terminal would otherwise open
 *  there, with the message nowhere in sight. Pins stay as they were. */
export function layoutForMessage(active: Tab, pinned: Set<Tab>): Tab {
  const chat: Tab = CANONICAL_TABS[0];
  return visiblePanes(active, pinned).includes(chat) ? active : chat;
}
