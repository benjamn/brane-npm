/**
 * Which part of a zoomed PDF page to redraw sharply.
 *
 * `PdfView` draws every page once, at fit-to-width, and zoom stretches that
 * picture. On top of it goes a sharp drawing of just what is on screen, plus
 * a margin so a short scroll stays on it. Its size depends on the screen and
 * never on the zoom or the page count, which is the point: whole pages
 * redrawn at 6x would run a phone out of memory.
 *
 * Pure, so `src/test/pdf-region.test.ts` pins it without a browser.
 */

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** How far past the screen's edges to draw, as a fraction of its size. */
export const REGION_MARGIN = 0.25;

/** iOS refuses a canvas of more pixels than this; it is also as much memory
 *  (64 MB) as one drawing should ever take. */
export const MAX_REGION_PIXELS = 16_777_216;

function intersect(a: Rect, b: Rect): Rect | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const width = Math.min(a.left + a.width, b.left + b.width) - left;
  const height = Math.min(a.top + a.height, b.top + b.height) - top;
  return width > 0 && height > 0 ? { left, top, width, height } : null;
}

/** The part of `page` on screen in `view`, relative to the page; both are in
 *  the scroller's content coordinates. `null` when none of it is. */
export function visibleRegion(page: Rect, view: Rect): Rect | null {
  const r = intersect(page, view);
  return r && { ...r, left: r.left - page.left, top: r.top - page.top };
}

/** That, with the margin, cut to the page and to whole pixels. */
export function sharpRegion(page: Rect, view: Rect): Rect | null {
  if (!intersect(page, view)) return null;
  const mx = view.width * REGION_MARGIN;
  const my = view.height * REGION_MARGIN;
  const r = visibleRegion(page, {
    left: view.left - mx, top: view.top - my, width: view.width + 2 * mx, height: view.height + 2 * my,
  });
  if (!r) return null;
  const left = Math.floor(r.left);
  const top = Math.floor(r.top);
  return { left, top, width: Math.ceil(r.left + r.width) - left, height: Math.ceil(r.top + r.height) - top };
}

/** Whether a drawing of `drawn` still covers `needed`, to the pixel or so. */
export function covers(drawn: Rect, needed: Rect): boolean {
  return drawn.left <= needed.left + 1 && drawn.top <= needed.top + 1
    && drawn.left + drawn.width >= needed.left + needed.width - 1
    && drawn.top + drawn.height >= needed.top + needed.height - 1;
}

/** Whether a drawing made of `drawn` when the page was `drawnPageW` wide is
 *  still the one to show: any zoom since, or a scroll off it, and it isn't. */
export function isCurrent(drawnPageW: number, drawn: Rect, page: Rect, needed: Rect): boolean {
  return drawnPageW === page.width && covers(drawn, needed);
}

/** Where such a drawing goes now, in the scroller's coordinates: over the same
 *  part of the page, however wide the page has become since. */
export function placeRegion(drawnPageW: number, drawn: Rect, page: Rect): Rect {
  const k = page.width / drawnPageW;
  return { left: page.left + drawn.left * k, top: page.top + drawn.top * k, width: drawn.width * k, height: drawn.height * k };
}

/** Canvas pixels per CSS pixel: the screen's own density, or less where that
 *  would pass the limit. */
export function regionDensity(region: Rect, devicePixelRatio: number): number {
  return Math.min(devicePixelRatio, Math.sqrt(MAX_REGION_PIXELS / (region.width * region.height)));
}
