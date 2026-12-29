/** 🔬 Search from inside a narrative: an input under the header, and the hits
 *  over the panes. 💬 Here is this narrative; 🌐 Elsewhere is the rest of its
 *  brane. The panes stay mounted beneath and nothing in them scrolls, so
 *  closing the search puts back exactly what was there.
 *
 *  It wraps the panes rather than sitting beside them so the query can live in
 *  here: a keystroke then redraws the search, not the narrative screen. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { searchFromNarrative, type AroundSearch, type ConnectionParams, type SearchHit } from "@/lib/api";
import { inAppLinkProps, narrativeHref } from "@/lib/routes";
import { FINE_POINTER } from "@/lib/pointer";
import { HitSnippet, SectionBar, searchStyles, type SearchOrder } from "@/components/SearchParts";
import { NarrativeIdentity, useActivitySpan } from "@/components/NarrativeMeta";
import { agentTypeOf } from "@shared/narrative-format";
import { groupHits, orderHits } from "@shared/search-sections";

const DEBOUNCE_MS = 300;

/** A section's order, remembered on this device like the other view
 *  preferences. */
function useStoredOrder(section: "here" | "elsewhere"): [SearchOrder, () => void] {
  const key = `brane:search-order:${section}`;
  const [order, setOrder] = useState<SearchOrder>(() => {
    try { return localStorage.getItem(key) === "recent" ? "recent" : "relevance"; } catch { return "relevance"; }
  });
  const toggle = () => {
    const next = order === "recent" ? "relevance" : "recent";
    setOrder(next);
    try { localStorage.setItem(key, next); } catch {}
  };
  return [order, toggle];
}

export default function NarrativeSearch({
  conn,
  nid,
  open,
  initialQuery,
  focused,
  showClose,
  onQuery,
  onOpenHit,
  onOpenNarrative,
  onClose,
  children,
}: {
  conn: ConnectionParams | null;
  nid: string;
  open: boolean;
  /** The query the URL arrived with. */
  initialQuery: string;
  /** Whether this screen is the one in front. The URL belongs to that one. */
  focused: boolean;
  /** The header is hidden (a phone in landscape), and its 🔬 with it, so the
   *  bar carries the way out. */
  showClose: boolean;
  /** The query settled: put it in the URL. */
  onQuery: (query: string) => void;
  onOpenHit: (nid: string, seq: number) => void;
  onOpenNarrative: (nid: string) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const [text, setText] = useState(initialQuery);
  const [found, setFound] = useState<AroundSearch | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hereCollapsed, setHereCollapsed] = useState(false);
  const [elsewhereCollapsed, setElsewhereCollapsed] = useState(false);
  const [hereOrder, toggleHereOrder] = useStoredOrder("here");
  const [elsewhereOrder, toggleElsewhereOrder] = useStoredOrder("elsewhere");
  const query = open ? text.trim() : "";

  // Closing is done with the query; the next search starts empty.
  useEffect(() => {
    if (!open) setText("");
  }, [open]);

  useEffect(() => {
    setError(null);
    if (!conn || !query) {
      setFound(null);
      return;
    }
    // The last answer stays up until the next one lands, so typing doesn't
    // blink; `live` drops an answer that a later keystroke has overtaken.
    let live = true;
    const timer = setTimeout(() => {
      searchFromNarrative(conn, query, nid)
        .then((data) => { if (live) setFound({ ...data, query }); })
        .catch((err) => {
          if (!live) return;
          setFound(null);
          setError(err instanceof Error ? err.message : String(err));
        });
    }, DEBOUNCE_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [conn, nid, query]);

  // The router writes to whichever screen is in front, so a screen behind it
  // must not write at all.
  const writtenRef = useRef(initialQuery.trim());
  useEffect(() => {
    if (!open) {
      writtenRef.current = "";
      return;
    }
    if (!focused || writtenRef.current === query) return;
    const timer = setTimeout(() => {
      writtenRef.current = query;
      onQuery(query);
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [open, focused, query, onQuery]);

  const here = useMemo(() => orderHits(found?.here ?? [], hereOrder), [found, hereOrder]);
  const elsewhere = useMemo(
    () => groupHits(orderHits(found?.elsewhere ?? [], elsewhereOrder)),
    [found, elsewhereOrder],
  );
  const foldOf = useMemo(() => new Map(found?.narratives.map((n) => [n.id, n.fold_path])), [found]);

  const submit = () => {
    // A touch keyboard's Search key only puts the keyboard away, which
    // submitting does by itself. Enter on a real one opens the top hit, once
    // the hits are for what is typed.
    if (!FINE_POINTER || found?.query !== query) return;
    const top = here[0] ?? elsewhere[0]?.hits[0];
    if (top) onOpenHit(top.narrative_id, top.seq);
  };

  // Esc closes the search wherever the focus is: a click on the header or on
  // the results' background leaves it on nothing in here. Not while a dialog
  // is up or in another text field, whose own Esc it is, nor mid-composition,
  // where Esc drops the candidate. In the capture phase, because RNW's
  // TextInput stops a keydown from bubbling this far.
  useEffect(() => {
    if (Platform.OS !== "web" || !open || !focused) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      if (target?.matches?.("input, textarea") && !target.closest('[role="search"]')) return;
      onClose();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, focused, onClose]);

  return (
    <View style={styles.fill}>
      {open && (
        <View style={styles.bar} {...({ role: "search" } as object)}>
          <TextInput
            style={searchStyles.input}
            aria-label="Search this narrative"
            placeholder="Search this narrative…"
            placeholderTextColor="#556"
            value={text}
            onChangeText={setText}
            onSubmitEditing={submit}
            blurOnSubmit={!FINE_POINTER}
            autoFocus={!initialQuery}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
          />
          {showClose && (
            <Pressable role="button" aria-label="Close search" onPress={onClose} hitSlop={8} style={styles.close}>
              <Text style={[styles.closeText, searchStyles.lit]}>🔬</Text>
            </Pressable>
          )}
        </View>
      )}
      <View style={styles.fill}>
        {query ? (
          <View style={styles.results}>
            <ScrollView style={styles.fill} contentContainerStyle={styles.content}>
              {error ? (
                <Text style={styles.note} role="alert">{error}</Text>
              ) : !found ? (
                <Text style={styles.note}>Searching…</Text>
              ) : (
                <>
                  <SectionBar
                    icon="💬"
                    label="Here"
                    count={here.length}
                    collapsed={hereCollapsed}
                    onToggle={() => setHereCollapsed((v) => !v)}
                    order={hereOrder}
                    onToggleOrder={toggleHereOrder}
                  />
                  {!hereCollapsed && (
                    <View style={styles.section}>
                      {here.length === 0 && <Text style={styles.note}>Nothing in this narrative.</Text>}
                      {here.map((h) => <HitRow key={h.seq} hit={h} onOpen={onOpenHit} />)}
                    </View>
                  )}
                  <SectionBar
                    icon="🌐"
                    label="Elsewhere"
                    count={found.elsewhere.length}
                    collapsed={elsewhereCollapsed}
                    onToggle={() => setElsewhereCollapsed((v) => !v)}
                    order={elsewhereOrder}
                    onToggleOrder={toggleElsewhereOrder}
                  />
                  {!elsewhereCollapsed && (
                    <View style={styles.section}>
                      {elsewhere.length === 0 && <Text style={styles.note}>Nothing in other narratives.</Text>}
                      {elsewhere.map((g) => (
                        <View key={g.nid} style={styles.card}>
                          <Pressable role="button" onPress={() => onOpenNarrative(g.nid)}>
                            <NarrativeIdentity id={g.nid} foldPath={foldOf.get(g.nid)} />
                          </Pressable>
                          {g.hits.map((h) => <HitRow key={h.seq} hit={h} onOpen={onOpenHit} />)}
                        </View>
                      ))}
                    </View>
                  )}
                </>
              )}
            </ScrollView>
          </View>
        ) : null}
        {children}
      </View>
    </View>
  );
}

/** One hit: who said it and when, over the words that matched. A real link,
 *  so ⌘-click opens the message in a new tab. */
function HitRow({ hit, onOpen }: { hit: SearchHit; onOpen: (nid: string, seq: number) => void }) {
  const when = useActivitySpan(hit.time);
  const speaker =
    hit.type === "human_signal" ? "you"
    : !hit.source || hit.source === hit.narrative_id ? agentTypeOf(hit.narrative_id)
    : hit.source;
  return (
    <View
      style={styles.hit}
      {...(inAppLinkProps(narrativeHref(hit.narrative_id, hit.seq), () => onOpen(hit.narrative_id, hit.seq)) as object)}
    >
      <Text style={styles.hitMeta} numberOfLines={1}>
        {speaker}:{hit.seq}{when ? ` · ${when}` : ""}
      </Text>
      <HitSnippet content={hit.content} matches={hit.matches} lines={3} />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: "#1a1a1e",
    // Over the panes, so the input's glow isn't cut off at its edge.
    zIndex: 6,
  },
  close: { paddingLeft: 12 },
  closeText: { fontSize: 20 },
  // Opaque, and over the tab bar as well as the panes: a tab tapped under a
  // screen of results would appear to do nothing.
  results: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 5,
    backgroundColor: "#111",
  },
  content: { padding: 12 },
  section: { gap: 10, marginBottom: 14 },
  card: {
    gap: 8,
    padding: 12,
    borderRadius: 8,
    backgroundColor: "#1e1e24",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "#333",
  },
  hit: {
    gap: 3,
    ...(Platform.OS === "web" ? { cursor: "pointer", textDecorationLine: "none" } : {}),
  } as any,
  hitMeta: { color: "#888", fontSize: 12, fontFamily: "monospace" },
  note: { color: "#888", fontSize: 14, paddingVertical: 6 },
});
