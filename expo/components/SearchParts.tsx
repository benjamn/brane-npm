/** What the app's two searches share: the list page's, and the one inside a
 *  narrative (`NarrativeSearch`). Both open from a 🦠 menu's 🔬 item. */
import { useMemo } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { buildHitSnippet, type MatchRange, type SnippetOptions } from "@shared/hit-snippet";

/** A search hit's text, windowed onto where the query matched and with the
 *  matches painted (see src/shared/hit-snippet.ts). The daemon says what
 *  matched, from the index's own tokenizer; nothing here re-scans the text. */
export function HitSnippet({
  content,
  matches,
  lines,
  ...opts
}: { content: string; matches?: readonly MatchRange[]; lines: number } & SnippetOptions) {
  const segments = useMemo(
    () => buildHitSnippet(content, matches, opts),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [content, matches, opts.stripHeading, opts.window, opts.lead],
  );
  return (
    // The box carries the padding, not the clamped Text: a line clamp cuts at
    // the padding edge, so vertical padding on the Text would leave the top
    // of the next (hidden) line showing — invisible for plain text, a pink
    // strip when that line holds a painted match.
    <View style={styles.hitSnippetBox}>
      <Text style={styles.hitSnippet} numberOfLines={lines}>
        {segments.map((s, j) =>
          s.match ? (
            <Text key={j} style={styles.hitMatch}>
              {s.text}
            </Text>
          ) : (
            s.text
          ),
        )}
      </Text>
    </View>
  );
}

/** Result ordering for a search section: by semantic relevance (best match
 *  first) or by recency (newest first). */
export type SearchOrder = "relevance" | "recent";

/** A full-width tappable section heading bar with explicit toggle states,
 *  shared by every search section, on the list page and in a narrative, so they
 *  read alike.
 *  When `order`/`onToggleOrder` are supplied, it also renders an emoji order
 *  toggle (🎯 relevance ↔ 🕘 recent) to the right of the leftmost label. */
export function SectionBar({
  icon,
  label,
  count,
  collapsed,
  onToggle,
  order,
  onToggleOrder,
}: {
  icon: string;
  label: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
  order?: SearchOrder;
  onToggleOrder?: () => void;
}) {
  return (
    // The bar itself is inert; only the Show/Hide chip (right) toggles collapse,
    // so barely missing the 🧲/🕰️ order control can't accidentally hide results.
    <View style={[styles.bar, collapsed && styles.barCollapsed]}>
      <Text style={styles.barIcon}>{icon}</Text>
      <Text style={styles.barLabel} numberOfLines={1}>{label}</Text>
      <Text style={styles.barCount} numberOfLines={1}>{count}</Text>
      <View style={{ flex: 1 }} />
      {order && onToggleOrder && !collapsed && (
        // Purely textual — the emoji weren't earning their pixels. Sizes to
        // fit its label (HIDE stays pinned right, so only this pill's left
        // edge shifts as the word changes).
        <Pressable
          onPress={onToggleOrder}
          role="button"
          hitSlop={6}
          style={({ pressed }) => [styles.barPill, pressed && styles.barPillPressed]}
        >
          <Text style={styles.barOrderLabel}>
            {order === "recent" ? "Recency" : "Relevance"}
          </Text>
        </Pressable>
      )}
      {/* Same pill style as the order toggle. The verb names the action; the
          chevron was redundant chrome, so it's gone. */}
      <Pressable
        onPress={onToggle}
        role="button"
        aria-expanded={!collapsed}
        hitSlop={6}
        style={({ pressed }) => [styles.barPill, pressed && styles.barPillPressed]}
      >
        <Text style={styles.barToggle}>{collapsed ? "Show" : "Hide"}</Text>
      </Pressable>
    </View>
  );
}

/** The pink of an open search: the lit 🔬 that stands in for the 🦠, and the
 *  input under it. */
export const searchStyles = StyleSheet.create({
  lit: {
    ...(Platform.OS === "web"
      ? {
          textShadow: [
            "0 0 10px rgba(255, 130, 180, 0.9)",
            "0 0 25px rgba(255, 110, 165, 0.7)",
            "0 0 50px rgba(255, 100, 155, 0.4)",
            "0 2px 15px rgba(255, 120, 170, 0.6)",
          ].join(", "),
        }
      : {
          textShadowColor: "rgba(255, 130, 180, 0.8)",
          textShadowOffset: { width: 0, height: 0 },
          textShadowRadius: 16,
        }),
  } as any,
  input: {
    flex: 1,
    color: "#d8d8dd",
    fontSize: 16,
    fontFamily: "monospace",
    backgroundColor: "#222228",
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
    borderColor: "rgba(255, 130, 180, 0.4)",
    ...(Platform.OS === "web"
      ? {
          outlineStyle: "none",
          boxShadow: [
            "0 0 6px rgba(255, 130, 180, 0.5)",
            "0 0 14px rgba(255, 110, 165, 0.35)",
            "0 0 28px rgba(255, 100, 155, 0.2)",
          ].join(", "),
        }
      : {}) as any,
  },
});

const styles = StyleSheet.create({
  hitSnippetBox: {
    paddingLeft: 10,
    paddingVertical: 3,
    borderLeftWidth: 2,
    borderLeftColor: "rgba(255, 130, 180, 0.5)",
    backgroundColor: "rgba(255, 130, 180, 0.04)",
    borderRadius: 2,
  },
  // No padding here: see HitSnippet.
  hitSnippet: {
    color: "#b0a890",
    fontSize: 12,
    lineHeight: 17,
  },
  hitMatch: {
    color: "#ffd9ec",
    fontWeight: "700",
    backgroundColor: "rgba(255, 130, 180, 0.22)",
  },
  // Full-width tappable Wiki heading bar with explicit toggle states.
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 11,
    paddingHorizontal: 12,
    marginBottom: 8,
    borderRadius: 8,
    backgroundColor: "rgba(143, 212, 180, 0.12)",
    borderWidth: 1,
    borderColor: "rgba(143, 212, 180, 0.35)",
    ...(Platform.OS === "web" ? { userSelect: "none" } : {}),
  } as any,
  barCollapsed: {
    backgroundColor: "rgba(143, 212, 180, 0.06)",
    borderColor: "rgba(143, 212, 180, 0.22)",
  },
  barPillPressed: {
    backgroundColor: "rgba(143, 212, 180, 0.18)",
  },
  // Shared pill for the bar's two right-side controls — the 🧲/🕰️ order toggle
  // and the Show/Hide toggle — so they read identically (radius 9, dark fill,
  // green border).
  barPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingVertical: 3,
    paddingHorizontal: 8,
    borderRadius: 9,
    flexShrink: 0,
    // Darker than the faint-green header bar so the colored emoji pops; the
    // green border keeps the pill defined against the darker fill.
    backgroundColor: "rgba(0, 0, 0, 0.32)",
    borderWidth: 1,
    borderColor: "rgba(143, 212, 180, 0.35)",
    ...(Platform.OS === "web" ? { cursor: "pointer", userSelect: "none" } : {}),
  } as any,
  barOrderLabel: {
    // Light weight, bright against the dark bar — distinct from the muted
    // HIDE/SHOW, since this is the live control. Uppercase to match the bar.
    // No fixed width: the pill sizes to fit its label.
    color: "#cdeede",
    fontSize: 13,
    fontWeight: "400",
    letterSpacing: 0.5,
    textTransform: "uppercase",
  },
  barIcon: {
    fontSize: 15,
  },
  barLabel: {
    color: "#8fd4b4",
    fontSize: 13,
    fontWeight: "700",
    letterSpacing: 1,
    textTransform: "uppercase",
    flexShrink: 1,
  },
  // Plain count, no badge — the digits earn their place; the rounded
  // background was chrome that didn't.
  barCount: {
    color: "#bfe6d3",
    fontSize: 12,
    fontWeight: "700",
    fontFamily: "monospace",
    flexShrink: 0,
  },
  // Matches the order chip's label (barOrderLabel) so both pills read alike.
  barToggle: {
    color: "#cdeede",
    fontSize: 13,
    fontWeight: "400",
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
});
