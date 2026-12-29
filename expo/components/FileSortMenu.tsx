import { useCallback, useState } from "react";
import { Platform, Pressable, StyleSheet, Text } from "react-native";
import ContextMenu from "./ContextMenu";
import { FILE_SORT_KEYS, tapFileSort, type FileSort, type FileSortKey } from "@shared/file-sort";

const LABELS: Record<FileSortKey, string> = { name: "Name", size: "Size", time: "Time" };
const ORDERS: Record<FileSortKey, Record<FileSort["dir"], string>> = {
  name: { asc: "A→Z", desc: "Z→A" },
  size: { asc: "smallest first", desc: "largest first" },
  time: { asc: "oldest first", desc: "newest first" },
};
const ARROWS: Record<FileSort["dir"], string> = { asc: "↑", desc: "↓" };

/** The sort control over a listing's metadata column: the current sort, and
 *  behind it a menu of what to sort by. Tapping the current row flips its
 *  order. The menu stays open so each tap shows its effect on the list. */
export default function FileSortMenu({ sort, onChange }: {
  sort: FileSort;
  onChange: (sort: FileSort) => void;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const current = `${LABELS[sort.key]} ${ARROWS[sort.dir]}`;
  return (
    <>
      <Pressable
        role="button"
        aria-label={`Sort by ${current}`}
        aria-expanded={open}
        onPress={() => setOpen((v) => !v)}
        style={styles.trigger}
      >
        <Text style={[styles.label, open && styles.lit]}>{current}</Text>
      </Pressable>
      {open && (
        <ContextMenu
          hue="blue"
          onClose={close}
          items={FILE_SORT_KEYS.map((key) => {
            const pressed = key === sort.key;
            // Another row says the order a tap on it would give.
            const { dir } = pressed ? sort : tapFileSort(sort, key);
            return {
              label: LABELS[key],
              detail: ORDERS[key][dir],
              pressed,
              keepOpen: true,
              onPress: () => onChange(tapFileSort(sort, key)),
            };
          })}
        />
      )}
    </>
  );
}

const styles = StyleSheet.create({
  // The label's right edge lands on the column's: 14 + 6 is the 20 a row is
  // inset by (bodyContent's 12, dirItem's 8).
  trigger: { height: 36, justifyContent: "center", paddingHorizontal: 6, marginRight: 14 },
  label: {
    color: "#6cb6ff",
    fontSize: 12,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
  lit: {
    color: "#fff",
    textShadowColor: "rgba(120, 190, 255, 0.9)",
    textShadowOffset: { width: 0, height: 0 },
    textShadowRadius: 10,
  },
});
