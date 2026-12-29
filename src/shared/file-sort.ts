/** How the Files view orders a folder's listing, and which fact about each
 *  entry its one metadata column shows. Pure, so the ordering rules are
 *  pinned by `src/test/file-sort.test.ts`. The daemon always sends name
 *  order; the app re-sorts what it already has, so a tap costs no request. */

export type FileSortKey = "name" | "size" | "time";

export interface FileSort {
  key: FileSortKey;
  dir: "asc" | "desc";
}

export const FILE_SORT_KEYS: readonly FileSortKey[] = ["name", "size", "time"];

/** Where each key starts: what you most likely came to that sort for. */
const FIRST_DIR: Record<FileSortKey, FileSort["dir"]> = { name: "asc", size: "desc", time: "desc" };

export const DEFAULT_FILE_SORT: FileSort = { key: "name", dir: FIRST_DIR.name };

/** What tapping `key` in the menu gives: a new key in its first order, the
 *  current key in the other one. */
export function tapFileSort(current: FileSort, key: FileSortKey): FileSort {
  if (current.key !== key) return { key, dir: FIRST_DIR[key] };
  return { key, dir: current.dir === "asc" ? "desc" : "asc" };
}

export function serializeFileSort(sort: FileSort): string {
  return `${sort.key}:${sort.dir}`;
}

/** Reads a stored sort back; anything unrecognized is the default. */
export function parseFileSort(stored: string | null | undefined): FileSort {
  const [key, dir] = (stored ?? "").split(":");
  if (!FILE_SORT_KEYS.includes(key as FileSortKey) || (dir !== "asc" && dir !== "desc")) return DEFAULT_FILE_SORT;
  return { key: key as FileSortKey, dir };
}

interface SortableEntry {
  name: string;
  is_dir: boolean;
  size: number | null;
  mtime: number;
}

/** A sorted copy of a folder's entries.
 *
 *  - By name or size, folders come first. They have no size, so by size they
 *    stay A→Z whichever way the files run.
 *  - By time, folders and files mix. A folder's own time changes only when
 *    something directly inside it is added, removed or renamed, so grouping
 *    folders first would put the file just written below less telling dates.
 *  - An entry without the fact (a `.gz` member's size, an archive folder's
 *    date) goes last in both directions. Ties go A→Z. */
export function sortEntries<T extends SortableEntry>(entries: readonly T[], sort: FileSort): T[] {
  const sign = sort.dir === "asc" ? 1 : -1;
  const byName = (a: T, b: T) => a.name.localeCompare(b.name);
  const value = (e: T): number | null =>
    sort.key === "size" ? e.size : e.mtime > 0 ? e.mtime : null;
  return [...entries].sort((a, b) => {
    if (sort.key !== "time" && a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    if (sort.key === "name") return sign * byName(a, b);
    const va = value(a);
    const vb = value(b);
    if (va === null || vb === null) {
      if (va === vb) return byName(a, b);
      return va === null ? 1 : -1;
    }
    return sign * (va - vb) || byName(a, b);
  });
}
