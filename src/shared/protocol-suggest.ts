/** The composer's `/` typeahead: which `/command` is being typed at the caret,
 *  and which protocols it could be. Pure and synchronous, so every keystroke
 *  is answered from the catalog the screen already holds (`useProtocolView`),
 *  with no request and no debounce.
 *
 *  Matching works per dotted segment: each piece of what was typed is a prefix
 *  of the same piece of the name, so `/b.s` offers `/brane.scribe` and
 *  `/brane.summarize`, and `/h.s` offers `/home.summarize` where home has one.
 *  Results are ordered as `read_protocol` searches: fold, then home, then brane;
 *  a lone `/` leads with `/help`, then what this device used most recently.
 *  See docs/protocols.md#the-app. */

import { parseProtocolRef, SEARCH_ORDER, type ProtocolNamespace } from "./protocol-names.js";

/** The `/word` under the caret. `start` is the slash; `end` is past the last
 *  name character, which may lie beyond the caret when it sits mid-word, so a
 *  completion replaces the whole word. `query` is what was typed between the
 *  slash and the caret. */
export interface SlashToken {
  start: number;
  end: number;
  query: string;
}

/** The characters of a protocol name: `PROTOCOL_PATTERN`'s set
 *  (markdown-protocols.ts), so the strip offers only what the chat links. */
function isNameChar(c: string): boolean {
  return /[A-Za-z0-9_.-]/.test(c);
}

/** What may stand before a `/command`'s slash: the start of the text,
 *  whitespace, or an opening bracket or quote. A letter, digit or `/` there
 *  makes it a path or `and/or`, never a command. */
function isBoundary(c: string | undefined): boolean {
  return c === undefined || /[\s([{"'`]/.test(c);
}

/** The `/command` being typed at `caret`, or null when the caret isn't in one.
 *  Linear in the word's length: it walks out from the caret, never over the
 *  whole text. */
export function slashTokenAt(text: string, caret: number): SlashToken | null {
  if (caret < 1 || caret > text.length) return null;
  let i = caret;
  while (i > 0 && isNameChar(text[i - 1])) i--;
  const slash = i - 1;
  if (slash < 0 || text[slash] !== "/") return null;
  if (!isBoundary(text[slash - 1])) return null;
  const query = text.slice(i, caret);
  // A name starts with a letter: `/2026` and `/.config` are not commands.
  if (query.length > 0 && !/[A-Za-z]/.test(query[0])) return null;
  let end = caret;
  while (end < text.length && isNameChar(text[end])) end++;
  return { start: slash, end, query };
}

/** One protocol as the catalog lists it: what `GET /api/protocols?nid=`
 *  returns (`ProtocolInfo` in expo/lib/api.ts), narrowed to what ranking
 *  reads. */
export interface CatalogEntry {
  name: string;
  description?: string;
  /** The namespace of the file in force; absent from older daemons, whose
   *  protocols are all built-ins. */
  from?: ProtocolNamespace;
  /** Every namespace with this name, most local first. */
  layers?: Array<{ from: ProtocolNamespace }>;
}

export interface ProtocolSuggestion {
  /** The name to insert after the slash: `review` or `brane.review`. */
  command: string;
  /** The namespace whose file this command reads. */
  from: ProtocolNamespace;
  /** A qualified name whose file is shadowed by a more local one of the same
   *  name: `/brane.review` when the fold has its own `/review`. */
  shadowed: boolean;
  description?: string;
}

/** Not offered: `prelude` is prepended to every protocol and is never invoked
 *  on its own. */
const HIDDEN = new Set(["prelude"]);

/** First for a lone `/`, whatever the order behind it. */
const PINNED = "help";

/** How well a candidate matched; lower is better. `Prefix`: each typed
 *  segment is a prefix of the name's segment at the same place. `Word`: an
 *  undotted query is a prefix of a later word in the name, so `/loop` finds
 *  `LIVE_loop` and `/draft` finds `reviewer.draft`. */
const Tier = { Prefix: 0, Word: 1 } as const;
type Tier = (typeof Tier)[keyof typeof Tier];

function matchTier(command: string, query: string): Tier | null {
  const q = query.toLowerCase();
  const c = command.toLowerCase();
  if (q.length === 0) return Tier.Prefix;
  const qs = q.split(".");
  const cs = c.split(".");
  if (qs.length > 1) {
    if (qs.length > cs.length) return null;
    for (let i = 0; i < qs.length; i++) if (!cs[i].startsWith(qs[i])) return null;
    return Tier.Prefix;
  }
  if (c.startsWith(q)) return Tier.Prefix;
  const words = c.split(/[._-]/);
  for (let i = 1; i < words.length; i++) if (words[i].startsWith(q)) return Tier.Word;
  return null;
}

/** When each bare protocol name was last used in a sent signal, in ms: one
 *  device's history (expo/lib/protocolRecency.ts), never the daemon's. */
export type ProtocolRecency = Record<string, number>;

/** How many names a device remembers; the oldest are forgotten first. */
export const RECENCY_CAP = 50;

/** `prev` with each of `commands` (as linked: `review`, `brane.review`)
 *  stamped `now`. A qualified name counts for its bare name, since a bare `/`
 *  lists bare names; anything that isn't a protocol document is dropped. */
export function noteProtocolUse(prev: ProtocolRecency, commands: readonly string[], now: number): ProtocolRecency {
  const next: ProtocolRecency = { ...prev };
  for (const c of commands) {
    const ref = parseProtocolRef(c);
    if (ref.kind === "document") next[ref.name] = now;
  }
  const kept = Object.entries(next).sort(([, a], [, b]) => b - a).slice(0, RECENCY_CAP);
  return Object.fromEntries(kept);
}

/** A stored history as `JSON.parse` returned it, keeping only name → number
 *  entries: anything else (a hand-edited key, another app's value) reads as
 *  no history rather than an error. */
export function parseProtocolRecency(parsed: unknown): ProtocolRecency {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: ProtocolRecency = {};
  for (const [k, v] of Object.entries(parsed)) if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  return out;
}

/** Two copies of one device's history as one: each name's later use. Every
 *  mounted chat holds a copy (screens behind the top stay mounted, and a
 *  second tab has its own), so a write merges with what storage holds rather
 *  than replacing it with the writer's copy. Returns `a` itself when `b` adds
 *  nothing, so a refresh that changed nothing re-renders nothing. */
export function mergeProtocolRecency(a: ProtocolRecency, b: ProtocolRecency): ProtocolRecency {
  let out: ProtocolRecency | null = null;
  for (const [k, v] of Object.entries(b)) {
    if (!(k in a) || v > a[k]) (out ??= { ...a })[k] = v;
  }
  if (!out) return a;
  return Object.fromEntries(Object.entries(out).sort(([, x], [, y]) => y - x).slice(0, RECENCY_CAP));
}

/** The protocols `query` (what follows the slash) could be completing, best
 *  first: by match tier, then by namespace in search order (fold, home,
 *  brane), then in force before shadowed, then alphabetically. An undotted
 *  query offers bare names; a dotted one offers qualified names too, so
 *  `/b.s` reaches `/brane.scribe`. A lone `/` puts `/help` first and then
 *  orders by `recent`, newest first, the never-used after them in the order
 *  above. */
export function suggestProtocols(
  query: string,
  catalog: readonly CatalogEntry[],
  recent: ProtocolRecency = {},
): ProtocolSuggestion[] {
  const dotted = query.includes(".");
  const found: Array<ProtocolSuggestion & { tier: Tier }> = [];
  const seen = new Set<string>();
  const offer = (s: ProtocolSuggestion) => {
    if (seen.has(s.command)) return;
    const tier = matchTier(s.command, query);
    if (tier === null) return;
    seen.add(s.command);
    found.push({ ...s, tier });
  };
  for (const p of catalog) {
    if (HIDDEN.has(p.name)) continue;
    const from = p.from ?? "brane";
    offer({ command: p.name, from, shadowed: false, description: p.description });
    if (!dotted) continue;
    const layers = p.layers && p.layers.length > 0 ? p.layers : [{ from }];
    for (const l of layers) {
      // The catalog describes the file in force; a shadowed one goes without.
      const shadowed = l.from !== from;
      offer({ command: `${l.from}.${p.name}`, from: l.from, shadowed, description: shadowed ? undefined : p.description });
    }
  }
  const rank = (ns: ProtocolNamespace) => SEARCH_ORDER.indexOf(ns);
  const lastUsed = (s: ProtocolSuggestion) => (query.length === 0 ? recent[s.command] ?? 0 : 0);
  found.sort((a, b) =>
    a.tier - b.tier
    || lastUsed(b) - lastUsed(a)
    || rank(a.from) - rank(b.from)
    || Number(a.shadowed) - Number(b.shadowed)
    || a.command.toLowerCase().localeCompare(b.command.toLowerCase()));
  // A lone slash leads with /help, which lists everything else: the way in
  // for whoever doesn't yet know what to type.
  if (query.length === 0) {
    const help = found.findIndex((s) => s.command === PINNED);
    if (help > 0) found.unshift(...found.splice(help, 1));
  }
  return found.map(({ tier: _tier, ...s }) => s);
}

/** The text after choosing `command` for `token`: the word replaced by
 *  `/command` and one space, and where the caret goes. An existing space after
 *  the word is reused rather than doubled. */
export function applySuggestion(text: string, token: SlashToken, command: string): { text: string; caret: number } {
  const before = text.slice(0, token.start);
  const after = text.slice(token.end);
  const inserted = `/${command}`;
  if (after.startsWith(" ")) return { text: before + inserted + after, caret: before.length + inserted.length + 1 };
  return { text: `${before}${inserted} ${after}`, caret: before.length + inserted.length + 1 };
}
