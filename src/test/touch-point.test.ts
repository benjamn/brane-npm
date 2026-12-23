import { test } from "node:test";
import assert from "node:assert/strict";
import { touchPoint } from "../shared/touch-point.js";

const at = (clientX: number, clientY: number) => ({ clientX, clientY });

test("touchPoint reads a native event and a React one alike", () => {
  const native = { touches: [at(3, 4)], changedTouches: [at(3, 4)] };
  assert.deepEqual(touchPoint(native), { x: 3, y: 4 });
  assert.deepEqual(touchPoint({ nativeEvent: native }), { x: 3, y: 4 });
});

test("touchPoint is where a lifted finger was", () => {
  assert.deepEqual(touchPoint({ touches: [], changedTouches: [at(5, 6)] }), { x: 5, y: 6 });
});

test("touchPoint never reads WebKit's own pageX off the event", () => {
  const webkit = { touches: [at(3, 4)], changedTouches: [at(3, 4)], pageX: 99, pageY: 99 };
  assert.deepEqual(touchPoint(webkit), { x: 3, y: 4 });
});
