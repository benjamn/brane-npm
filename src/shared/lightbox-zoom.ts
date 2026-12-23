/**
 * The lightbox's zoom: where an image sits after a pinch, a double-tap, a
 * wheel or a drag.
 *
 * A `ZoomView` is what the CSS transform says, `translate(x, y) scale(scale)`
 * about the center of the box the image is fitted into, so `REST` is the
 * image as it opened. Every point passed in is measured from that same
 * center. The rule each function keeps: the bit of picture under the fingers
 * stays under the fingers, until that would pull the picture's edge inside
 * the box.
 *
 * Pure, so `src/test/lightbox-zoom.test.ts` pins it without a browser. The
 * listeners that feed it are in `expo/components/Lightbox.tsx`.
 */

export interface ZoomView {
  scale: number;
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

/** What the limits depend on: the box, and the image as fitted into it. */
export interface ZoomFrame {
  box: Size;
  fit: Size;
  maxScale: number;
}

export const REST: ZoomView = { scale: 1, x: 0, y: 0 };

/** How far an image with no pixels to run out of can be enlarged. */
export const VECTOR_MAX_SCALE = 8;

/** A double-tap enlarges at least this much, if the limit allows. */
export const DOUBLE_TAP_SCALE = 2.5;

/** Two taps this close together, in time and in space, are a double-tap. */
export const DOUBLE_TAP_MS = 250;
export const DOUBLE_TAP_SLOP = 40;

/** How far something `natural` pixels wide, shown `shown` CSS pixels wide, can
 *  be enlarged before it passes its native size, as a browser means it: one of
 *  its pixels to one CSS pixel, however many the screen packs into that. 1 (no
 *  zoom at all) when it is already shown at that size or larger. */
export function nativeSizeScale(natural: number, shown: number): number {
  return natural > 0 && shown > 0 ? Math.max(1, natural / shown) : 1;
}

/** The frame for an image of `natural` size shown whole in `box`: shrunk to
 *  fit, never enlarged, so a small image opens at its own size. Its limit is
 *  its native size, except a `vector` image's: that is sharp at any size, so it
 *  fills the box too. An
 *  image with no size of its own is taken to be one, filling the box. */
export function zoomFrame(natural: Size, box: Size, vector = false): ZoomFrame {
  if (!(natural.width > 0 && natural.height > 0 && box.width > 0 && box.height > 0)) {
    return { box, fit: box, maxScale: VECTOR_MAX_SCALE };
  }
  const whole = Math.min(box.width / natural.width, box.height / natural.height);
  const k = vector ? whole : Math.min(1, whole);
  const fit = { width: natural.width * k, height: natural.height * k };
  return { box, fit, maxScale: vector ? VECTOR_MAX_SCALE : nativeSizeScale(natural.width, fit.width) };
}

/** Whether there is any zooming in to do from fitted. */
export function canZoom(frame: ZoomFrame): boolean {
  return frame.maxScale > 1.001;
}

export function isZoomed(view: ZoomView): boolean {
  return view.scale > 1.001;
}

/** `view`, no smaller than fitted, no larger than the limit, and panned no
 *  further than the image's own edges. Along an axis where the image is
 *  smaller than the box, it stays centered. */
export function clampView(view: ZoomView, frame: ZoomFrame): ZoomView {
  const scale = Math.min(frame.maxScale, Math.max(1, view.scale));
  if (scale <= 1.001) return REST;
  const maxX = Math.max(0, (frame.fit.width * scale - frame.box.width) / 2);
  const maxY = Math.max(0, (frame.fit.height * scale - frame.box.height) / 2);
  return {
    scale,
    x: Math.min(maxX, Math.max(-maxX, view.x)),
    y: Math.min(maxY, Math.max(-maxY, view.y)),
  };
}

/** Scale to `scale`, moving what was under `from` to `to`. A pinch passes
 *  its midpoint then and now, so two fingers zoom and drag at once. */
export function zoomTo(view: ZoomView, scale: number, from: Point, to: Point, frame: ZoomFrame): ZoomView {
  const s = Math.min(frame.maxScale, Math.max(1, scale));
  const k = s / view.scale;
  return clampView({ scale: s, x: to.x - (from.x - view.x) * k, y: to.y - (from.y - view.y) * k }, frame);
}

export function panBy(view: ZoomView, dx: number, dy: number, frame: ZoomFrame): ZoomView {
  return clampView({ scale: view.scale, x: view.x + dx, y: view.y + dy }, frame);
}

/** A double-tap at `at`: back to fitted when zoomed, else enlarged there, by
 *  enough to fill the box when that is more, so a long screenshot becomes
 *  readable in one gesture. */
export function doubleTap(view: ZoomView, at: Point, frame: ZoomFrame): ZoomView {
  if (isZoomed(view)) return REST;
  const cover = Math.max(frame.box.width / frame.fit.width, frame.box.height / frame.fit.height);
  return zoomTo(view, Math.max(DOUBLE_TAP_SCALE, cover), at, at, frame);
}

/** Whether `at` is on the fitted picture, not the dark beside it. */
export function onPicture(at: Point, frame: ZoomFrame): boolean {
  return Math.abs(at.x) <= frame.fit.width / 2 && Math.abs(at.y) <= frame.fit.height / 2;
}
