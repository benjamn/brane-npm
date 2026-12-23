/**
 * The lightbox's gallery: which images and videos sit either side of the one
 * open.
 *
 * Tapping a chat image (or a video's ⛶) opens it full-screen, and from there
 * the operator steps to its neighbors without closing. "Neighbors" means
 * every image and video payload in the narrative, in the order the chat
 * shows them — oldest first, and within a message in the order its payloads
 * are laid out — so the sequence carries straight across message boundaries.
 *
 * The whole narrative, not just the pages the chat has loaded: the daemon
 * lists every one (`GET /api/narratives/:id/media`, which runs `galleryPaths`
 * over the narrative's payload lists), and `mergeGallery` adds what has
 * arrived in the chat since that list was read. The lightbox needs a
 * payload's URL, never its message, so nothing is paged into the chat.
 *
 * The Files view has a gallery too: the images and videos of the folder it
 * is showing (`folderGallery`).
 *
 * Pure, so the stepping rules are pinned by `src/test/lightbox-gallery.test.ts`
 * rather than by a browser.
 */

import { isInlinePayload, isVideoPayload } from "./payload-inline.js";

/** Whether the lightbox is what shows this file: an image or a video. The
 *  Files view has no other view for either. */
export function isLightboxFile(path: string): boolean {
  return isInlinePayload(path) || isVideoPayload(path);
}

/** The names in a folder's listing the lightbox steps through, in the order
 *  the listing shows them. A folder named like an image is a folder, and a
 *  link inside an archive is never followed, so neither is a stop. */
export function folderGallery(
  entries: readonly { name: string; is_dir: boolean; link?: string }[],
): string[] {
  return entries
    .filter((e) => !e.is_dir && e.link === undefined && isLightboxFile(e.name))
    .map((e) => e.name);
}

/** The slice of an event the gallery reads. */
export interface GalleryEvent {
  payloads?: string[] | null;
}

/** Every image and video payload path in `events`, in display order: what
 *  `MessageBubble` shows as a thumbnail or a player rather than a download.
 *  (A message lays out its images before its videos, and so does this.) */
export function galleryPaths(events: readonly GalleryEvent[]): string[] {
  const paths: string[] = [];
  for (const event of events) {
    if (!event.payloads) continue;
    paths.push(...event.payloads.filter(isInlinePayload), ...event.payloads.filter(isVideoPayload));
  }
  return paths;
}

/** The narrative's whole gallery as the daemon listed it (`full`, or `null`
 *  before it arrives or when it couldn't be read), plus whatever the chat
 *  has loaded that the list doesn't hold yet: media that arrived after it
 *  was read, which is newer than everything in it, so it goes on the end.
 *  Without the list, the chat's own loaded media is the gallery. */
export function mergeGallery(full: readonly string[] | null, loaded: readonly string[]): string[] {
  if (!full) return [...loaded];
  const have = new Set(full);
  return [...full, ...loaded.filter((p) => !have.has(p))];
}

/** Where `current` sits in `gallery`, and what lies either side of it.
 *  `index` is -1 when `current` isn't in the gallery at all (a hidden
 *  file the folder's listing leaves out, say), and then there is nowhere to step. No
 *  wrap-around: the first image has no `prev` and the last no `next`, so the
 *  ends of the chat read as ends. */
export function galleryPosition<T>(
  gallery: readonly T[],
  current: T,
): { index: number; count: number; prev: T | null; next: T | null } {
  const index = gallery.indexOf(current);
  if (index < 0) return { index, count: gallery.length, prev: null, next: null };
  return {
    index,
    count: gallery.length,
    prev: index > 0 ? gallery[index - 1] : null,
    next: index < gallery.length - 1 ? gallery[index + 1] : null,
  };
}

/** How far a touch must travel sideways before it is a swipe, in px. */
export const SWIPE_MIN_DX = 50;

/** A swipe must be this many times wider than it is tall, so a vertical
 *  drag (or a sloppy tap) never turns the page. */
export const SWIPE_AXIS_RATIO = 1.5;

/** Below this much travel a touch is still a tap, and closes the lightbox;
 *  above it the touch was a drag, and must not also close it. */
export const TAP_SLOP = 10;

/** Which way a finished touch steps the gallery: -1 for the previous image
 *  (finger moved right, as a page turns), +1 for the next (finger moved
 *  left), 0 when it wasn't a horizontal swipe. */
export function swipeStep(dx: number, dy: number): -1 | 0 | 1 {
  if (Math.abs(dx) < SWIPE_MIN_DX) return 0;
  if (Math.abs(dx) < Math.abs(dy) * SWIPE_AXIS_RATIO) return 0;
  return dx > 0 ? -1 : 1;
}

/** Which way a key steps the gallery: ← and → only. Anything else is 0 and
 *  is left alone, so Esc still reaches the modal's own close handling. */
export function keyStep(key: string): -1 | 0 | 1 {
  if (key === "ArrowLeft") return -1;
  if (key === "ArrowRight") return 1;
  return 0;
}
