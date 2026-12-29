import { useSyncExternalStore } from "react";
import { parseFileSort, serializeFileSort, type FileSort } from "@shared/file-sort";

/** The Files view's sort: one choice for every folder, remembered on this
 *  device (`localStorage`, like 🎨 Recolor). A store rather than the view's
 *  own state because screens behind the top one stay mounted, and Back should
 *  not find a folder in the order you had before. */

const KEY = "brane:files-sort";
const listeners = new Set<() => void>();
let current: FileSort | null = null;

function getFileSort(): FileSort {
  if (!current) {
    let stored: string | null = null;
    try { stored = localStorage.getItem(KEY); } catch {}
    current = parseFileSort(stored);
  }
  return current;
}

export function setFileSort(sort: FileSort): void {
  current = sort;
  try { localStorage.setItem(KEY, serializeFileSort(sort)); } catch {}
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useFileSort(): FileSort {
  return useSyncExternalStore(subscribe, getFileSort, getFileSort);
}
