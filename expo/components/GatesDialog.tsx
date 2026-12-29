/**
 * Gates: what an agent's narrative may reach of the rest of brane
 * (docs/agent-gates.md), as seven switches. One dialog in two places: a
 * narrative's 🦠 menu opens it on that narrative (`nid`), the list page's
 * 🦠 menu on the defaults, with a picker for whose.
 *
 * The daemon resolves every value and answers a change with the subject's
 * new state, so nothing here knows the order the defaults apply in. The
 * words are `src/shared/gates.ts`. Its card is the switchers' (CARD_* in
 * lib/pointer.ts), as the Devices layer's is.
 */

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { applyDefaultGates, fetchGates, fetchSpawnHistory, setGate, type ConnectionParams } from "@/lib/api";
import { AGENT_TYPES, agentsByRecency } from "@shared/agent-recency";
import { ALL_SUBJECT, applyOffer, defaultSubjects, gateNotes, gateRowViews, type SubjectGates } from "@shared/gates";
import { FINE_POINTER, CARD_TITLE_LINE, CARD_TITLE_GAP, CARD_SIDE_PAD, CARD_CLOSE_INSET } from "@/lib/pointer";

interface GatesDialogProps {
  visible: boolean;
  conn: ConnectionParams | null;
  /** The narrative to set gates for; without one, the defaults. */
  nid?: string;
  /** That narrative's agent type, to name the default it falls back to. */
  agentType?: string | null;
  onClose: () => void;
}

export default function GatesDialog({ visible, conn, nid, agentType, onClose }: GatesDialogProps) {
  // Whose it was, kept while the card fades out: the list page forgets the
  // narrative as it closes, and the card would turn into the defaults.
  const shown = useRef({ nid, agentType });
  if (visible) shown.current = { nid, agentType };
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.overlay} onPress={onClose} tabIndex={-1}>
        <Pressable style={[styles.card, FINE_POINTER && styles.cardTall]} onPress={(e) => e.stopPropagation()} tabIndex={-1}>
          <View style={styles.titleRow}>
            <Text style={styles.title} numberOfLines={1}>
              {shown.current.nid === undefined ? "Default gates" : <>Gates for <Text style={styles.nid}>{shown.current.nid}</Text></>}
            </Text>
            <Pressable style={styles.close} role="button" aria-label="Close" onPress={onClose}>
              <Text style={styles.closeText}>✕</Text>
            </Pressable>
          </View>
          {/* Mounted by the Modal only while it shows, so each opening reads
              the gates afresh. */}
          {conn && (
            <ScrollView style={styles.list}>
              {shown.current.nid === undefined ? (
                <Defaults conn={conn} />
              ) : (
                <Switches conn={conn} subject={shown.current.nid} agentType={shown.current.agentType} />
              )}
            </ScrollView>
          )}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

function Defaults({ conn }: { conn: ConnectionParams }) {
  const [picked, setPicked] = useState(ALL_SUBJECT);
  const [types, setTypes] = useState<string[]>([...AGENT_TYPES]);
  // The last subject's gates, on screen until the next one's arrive: a
  // spinner in between made the whole card collapse and grow back.
  const last = useRef<SubjectGates | null>(null);
  // Some subjects have notes and some none. The card is centered, so it
  // keeps the tallest it has been rather than move under each tap.
  const [tallest, setTallest] = useState(0);

  useEffect(() => {
    // Every type spawned here, `Other…` ones included, then the rest. If
    // the history can't be read, the picker keeps its usual order.
    fetchSpawnHistory(conn)
      .then(({ agents }) => setTypes(agentsByRecency([...new Set([...AGENT_TYPES, ...agents.map((a) => a.agent_type)])], agents)))
      .catch(() => {});
  }, [conn]);

  return (
    <>
      <View style={styles.picker} role="group" aria-label="Whose defaults">
        {defaultSubjects(types).map((s) => (
          <Pressable
            key={s.subject}
            role="button"
            aria-pressed={s.subject === picked}
            onPress={() => setPicked(s.subject)}
            style={[styles.pick, s.subject === picked && styles.pickOn]}
          >
            <Text style={[styles.pickText, s.subject === picked && styles.pickTextOn]}>{s.label}</Text>
          </Pressable>
        ))}
      </View>
      {/* Keyed, so an answer still on its way for the subject before lands
          nowhere. */}
      <View
        style={{ minHeight: tallest }}
        onLayout={({ nativeEvent }) => {
          const { height } = nativeEvent.layout;
          setTallest((t) => Math.max(t, height));
        }}
      >
        <Switches key={picked} conn={conn} subject={picked} last={last} />
      </View>
    </>
  );
}

/** `last` holds the gates shown before these: they stand in, inert, until
 *  this subject's own arrive. */
function Switches({ conn, subject, agentType, last }: {
  conn: ConnectionParams;
  subject: string;
  agentType?: string | null;
  last?: MutableRefObject<SubjectGates | null>;
}) {
  // undefined while loading, null from a daemon without gates.
  const [answer, setAnswer] = useState<SubjectGates | null | undefined>(undefined);
  // The change on its way, shown as if made. One at a time: each answer is
  // the whole state, so two that crossed could leave the older one showing.
  const [saving, setSaving] = useState<{ gate?: string; value: "on" | "off" | "default" } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [standIn] = useState(() => last?.current ?? null);
  // Only a slow answer is worth showing as a wait.
  const [slow, setSlow] = useState(false);
  const waiting = answer === undefined;

  useEffect(() => {
    if (answer && last) last.current = answer;
  }, [answer, last]);

  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setSlow(true), 300);
    return () => { clearTimeout(timer); setSlow(false); };
  }, [waiting]);

  const load = useCallback(async () => {
    try {
      setAnswer(await fetchGates(conn, subject));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [conn, subject]);

  useEffect(() => { void load(); }, [load]);

  // Without a gate: give running sessions the defaults as they stand.
  const change = async (gate: string | undefined, value: "on" | "off" | "default") => {
    // A stand-in's switches are another subject's.
    if (saving || waiting) return;
    setSaving({ gate, value });
    setError(null);
    try {
      setAnswer(await (gate === undefined ? applyDefaultGates(conn, subject) : setGate(conn, subject, gate, value)));
    } catch (err) {
      setError(`${gate === undefined ? "Not applied" : "Not saved"}: ${err instanceof Error ? err.message : String(err)}`);
      // A change whose answer was lost may still have been made.
      await load();
    } finally {
      setSaving(null);
    }
  };

  const errorLine = error && <Text style={styles.error} role="alert">{error}</Text>;
  const showing = answer === undefined && !error ? standIn ?? undefined : answer;
  if (showing === undefined) {
    if (!error) return <ActivityIndicator style={{ marginVertical: 24 }} color="#aaa" />;
    return (
      <>
        {errorLine}
        <Pressable role="button" style={styles.retry} onPress={() => { setError(null); void load(); }}>
          <Text style={styles.resetText}>Try again</Text>
        </Pressable>
      </>
    );
  }
  if (showing === null) return <Text style={styles.note}>This daemon's brane predates gates.</Text>;
  const offer = applyOffer(showing);

  return (
    <View aria-busy={waiting || undefined} style={waiting && slow && styles.dim}>
      {errorLine}
      {gateRowViews(showing, agentType).map((row) => {
        const busy = saving?.gate === row.gate;
        const on = busy && saving.value !== "default" ? saving.value === "on" : row.on;
        return (
          <View key={row.gate} style={styles.row}>
            <View style={[{ flex: 1, minWidth: 0 }, row.noEffect !== undefined && styles.dim]}>
              <Text style={styles.rowTitle}>{row.label}</Text>
              {row.detail !== "" && <Text style={styles.rowDetail}>{row.detail}</Text>}
              <View style={styles.originRow}>
                <Text style={[styles.origin, row.own && styles.originOwn]}>{row.noEffect ?? row.origin}</Text>
                {row.own && (
                  <Pressable
                    role="button"
                    aria-label={`Reset ${row.label} to its default`}
                    hitSlop={8}
                    disabled={saving !== null}
                    onPress={() => change(row.gate, "default")}
                  >
                    <Text style={styles.resetText}>Reset</Text>
                  </Pressable>
                )}
              </View>
            </View>
            <Switch label={row.label} on={on} busy={busy} dim={row.noEffect !== undefined} onPress={() => change(row.gate, on ? "off" : "on")} />
          </View>
        );
      })}
      {gateNotes(showing).map((note) => <Text key={note} style={styles.note}>{note}</Text>)}
      {offer && (
        <View style={styles.offer}>
          <Text style={styles.offerText}>{offer.text}</Text>
          <Pressable
            role="button"
            disabled={saving !== null || waiting}
            onPress={() => change(undefined, "default")}
            style={[styles.apply, saving !== null && styles.dim]}
          >
            <Text style={styles.applyText}>{offer.action}</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

/** A real <button>, so Space works as well as Enter: RNW's Pressable renders
 *  a `role="switch"` as a <div> that answers only Enter. */
function Switch({ label, on, busy, dim, onPress }: { label: string; on: boolean; busy: boolean; dim: boolean; onPress: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      aria-busy={busy || undefined}
      onClick={onPress}
      style={{
        flexShrink: 0,
        padding: "10px 0 10px 12px",
        border: "none",
        background: "none",
        cursor: "pointer",
        // Inside the box: the scroller clips a ring drawn outside it.
        outlineOffset: -2,
        opacity: busy ? 0.6 : dim ? 0.45 : 1,
      }}
    >
      <span
        style={{
          display: "block",
          width: 42,
          height: 24,
          borderRadius: 12,
          boxSizing: "border-box",
          padding: 3,
          backgroundColor: on ? "#3f9d6e" : "#3a3a42",
          transition: "background-color 140ms ease",
        }}
      >
        <span
          style={{
            display: "block",
            width: 18,
            height: 18,
            borderRadius: 9,
            backgroundColor: on ? "#fff" : "#a0a0a8",
            transform: on ? "translateX(18px)" : "none",
            transition: "transform 140ms ease",
          }}
        />
      </span>
    </button>
  );
}

// The switchers' card, as DevicesLayer's styles.
const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.6)", justifyContent: "center", alignItems: "center", padding: 24 },
  card: {
    backgroundColor: "#1e1e22",
    borderRadius: 12,
    paddingTop: CARD_TITLE_GAP,
    paddingHorizontal: CARD_SIDE_PAD,
    paddingBottom: CARD_SIDE_PAD,
    width: "100%",
    maxWidth: 420,
    // On a touch screen, backdrop above and below to tap away on.
    maxHeight: "80%",
    borderWidth: 1,
    borderColor: "#3a3a40",
  },
  cardTall: { maxHeight: "100%" },
  titleRow: { flexDirection: "row", alignItems: "center", marginBottom: CARD_TITLE_GAP },
  title: { flex: 1, color: "#d8d8dd", fontSize: 18, lineHeight: CARD_TITLE_LINE, fontWeight: "600" },
  close: {
    width: CARD_TITLE_LINE,
    height: CARD_TITLE_LINE,
    marginLeft: 12,
    marginRight: -CARD_CLOSE_INSET,
    alignItems: "center",
    justifyContent: "center",
  },
  closeText: { color: "#888", fontSize: 16, lineHeight: 16 },
  list: { flexGrow: 0 },
  nid: { fontSize: 16, fontFamily: "monospace" },
  picker: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 6 },
  pick: { backgroundColor: "#2a2a30", borderRadius: 8, paddingVertical: 7, paddingHorizontal: 12 },
  pickOn: { backgroundColor: "#2f5b45" },
  pickText: { color: "#aaa", fontSize: 14 },
  pickTextOn: { color: "#fff" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#3a3a40",
  },
  dim: { opacity: 0.55 },
  rowTitle: { color: "#d8d8dd", fontSize: 15 },
  rowDetail: { color: "#94949c", fontSize: 13, lineHeight: 18, marginTop: 1 },
  originRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 12, marginTop: 3 },
  origin: { color: "#8b8b94", fontSize: 12 },
  originOwn: { color: "#66d9a0" },
  resetText: { color: "#e0a070", fontSize: 12, fontWeight: "600" },
  retry: { alignSelf: "flex-start", paddingVertical: 8 },
  note: { color: "#94949c", fontSize: 12, lineHeight: 17, marginTop: 10 },
  // Stuck to the bottom of the scroller: on a phone the switches fill it,
  // and an offer below them would appear out of sight.
  offer: {
    position: "sticky" as "absolute",
    bottom: 0,
    backgroundColor: "#1e1e22",
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: "#3a3a40",
    marginTop: 10,
    paddingTop: 10,
  },
  offerText: { color: "#d8c9a0", fontSize: 12, lineHeight: 17 },
  apply: { alignSelf: "flex-start", backgroundColor: "#4a3a2a", borderRadius: 8, paddingVertical: 8, paddingHorizontal: 12, marginTop: 8 },
  applyText: { color: "#f0c090", fontSize: 14, fontWeight: "600" },
  error: { color: "#e07070", fontSize: 13, lineHeight: 18, marginVertical: 8 },
});
