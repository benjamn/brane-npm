interface Point {
  clientX: number;
  clientY: number;
}
interface TouchLists {
  touches: ArrayLike<Point>;
  changedTouches: ArrayLike<Point>;
}

/** Where a touch event's finger is, or was when it lifted.
 *
 *  Read from the event's touch lists, never from the event itself:
 *  `TouchEvent.pageX` exists in WebKit only, and in Chromium a swipe judged
 *  by it is `NaN` px long and goes nowhere. Takes a React event or a native
 *  one. */
export function touchPoint(e: TouchLists | { nativeEvent: TouchLists }): { x: number; y: number } {
  const native = "nativeEvent" in e ? e.nativeEvent : e;
  const t = native.touches[0] ?? native.changedTouches[0];
  return { x: t.clientX, y: t.clientY };
}
