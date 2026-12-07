/** The agent types the Spawn dialog offers by name, in the order it lists the
 *  ones never used. `brane spawn` takes any executable on the daemon's PATH;
 *  the dialog reaches the rest through "Other…". */
export const AGENT_TYPES = ["claude", "gemini", "goose", "copilot", "cline", "codex", "crush", "amp"] as const;

/** How recently one agent type was spawned: a row of `agents` from
 *  `GET /api/spawn-history`. */
export interface AgentHistoryEntry {
  agent_type: string;
  last_used: number;
  use_count: number;
}

/** The Spawn dialog's Agent list: `known` reordered most recently used first,
 *  the never-used ones after them in their given order. History for an agent
 *  outside `known` (one typed through "Other…") does not add an entry. */
export function agentsByRecency(
  known: readonly string[],
  history: readonly AgentHistoryEntry[],
): string[] {
  const lastUsed = new Map<string, number>();
  for (const h of history) {
    if (!lastUsed.has(h.agent_type) || h.last_used > lastUsed.get(h.agent_type)!) {
      lastUsed.set(h.agent_type, h.last_used);
    }
  }
  // Array.prototype.sort is stable, so ties (and every never-used agent) keep
  // the order `known` gives them.
  return [...known].sort(
    (a, b) => (lastUsed.get(b) ?? -Infinity) - (lastUsed.get(a) ?? -Infinity) || 0,
  );
}
