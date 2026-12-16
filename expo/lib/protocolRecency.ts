import {
  mergeProtocolRecency,
  noteProtocolUse,
  parseProtocolRecency,
  type ProtocolRecency,
} from "@shared/protocol-suggest";

/** This device's memory of which `/commands` it sent, and when: what orders the
 *  composer's strip on a lone `/`. Per device by the operator's choice, so it
 *  lives in `localStorage` and never reaches the daemon. Every access is
 *  guarded: a private window or blocked storage just means precedence order.
 *
 *  Storage is the copy of record. Each mounted chat holds its own copy in
 *  state, so a write re-reads storage and merges before writing back, and the
 *  composer refreshes its copy when a lone `/` opens the strip; otherwise the
 *  last chat to send would overwrite what another chat recorded. */
const KEY = "brane:protocol-recency";

export function readProtocolRecency(): ProtocolRecency {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? parseProtocolRecency(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

/** Stamp `commands` as used now on top of both `prev` and what storage holds,
 *  persist, and return the new history. */
export function recordProtocolUse(prev: ProtocolRecency, commands: readonly string[]): ProtocolRecency {
  if (commands.length === 0) return prev;
  const next = noteProtocolUse(mergeProtocolRecency(prev, readProtocolRecency()), commands, Date.now());
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch {}
  return next;
}
