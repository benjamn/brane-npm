/** What a touch on a video's seek band turns out to be. The band sits on a
 *  chat that scrolls vertically, and the chat's scroll is never disabled, so
 *  a touch does nothing until it has said which it is: one that moves
 *  sideways past the slop scrubs, one that moves up or down is the chat's
 *  (the band is `touch-action: pan-y`, so the browser scrolls it and cancels
 *  the pointer), and one that lifts before either is a tap, which seeks to
 *  where it lifted. A mouse has no scroll to share the band with, so it
 *  seeks from the press, primary button only.
 *
 *  Window-free, so the decision can be tested on its own. */

/** How far a touch must move, in px, before it is a scrub or a scroll. */
export const SCRUB_SLOP = 6;

export type ScrubIntent = "pending" | "scrub" | "scroll";

/** What a touch that has moved (dx, dy) from where it went down has become.
 *  Once it is "scrub" or "scroll" it stays that, so the caller keeps the
 *  first answer that isn't "pending". */
export function scrubIntent(dx: number, dy: number): ScrubIntent {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax < SCRUB_SLOP && ay < SCRUB_SLOP) return "pending";
  return ax > ay ? "scrub" : "scroll";
}

/** Whether a press seeks the moment it goes down: a mouse's (or a pen's)
 *  primary button does, a touch waits for `scrubIntent`, and any other
 *  button seeks nothing. */
export function seeksOnPress(pointerType: string, button: number): boolean {
  return pointerType !== "touch" && button === 0;
}
