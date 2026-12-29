/**
 * Archiving takes a narrative out of the list, so a session that is still
 * running must not be archivable: an agent gone rogue would otherwise be one
 * PATCH from out of sight while it carries on. The app offers Archive only on
 * an ended narrative (`src/shared/narrative-menu.ts`); this is the daemon
 * refusing the same request from any client.
 *
 * "Running" is any sign of life, not just the status column: a row can read
 * `ended` while an agent is still on the bridge (the stale-row case the menu
 * also guards) or its tmux session is still up. Unarchiving is never gated.
 *
 * The other way in is closed too: a revive in place unarchives
 * (`markRunning`), and an agent may not revive an archived narrative at all
 * (`reviveRefusal`, src/daemon/agent-gates.ts).
 */
import type Database from "better-sqlite3";

export interface ArchiveLiveness {
  status: string | null;
  mcpConnected: boolean;
  tmuxLive: boolean;
}

/** Record that a narrative's session is running, which takes it out of the
 *  archive: whoever restarted it, a running session is in the list. Returns
 *  whether it was archived. */
export function markRunning(db: Database.Database, nid: string): boolean {
  const wasArchived = db.prepare("UPDATE narratives SET archived = 0 WHERE id = ? AND archived = 1").run(nid).changes > 0;
  db.prepare("UPDATE narratives SET status = 'active' WHERE id = ?").run(nid);
  return wasArchived;
}

/** Why the narrative can't be archived yet, or null when it can. */
export function archiveRefusal({ status, mcpConnected, tmuxLive }: ArchiveLiveness): string | null {
  if (mcpConnected) return "its agent is still connected";
  if (tmuxLive) return "its session is still running";
  if (status !== "ended") return `its status is ${status ?? "unset"}, not ended`;
  return null;
}
