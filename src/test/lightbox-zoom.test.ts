import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  REST, VECTOR_MAX_SCALE, DOUBLE_TAP_SCALE,
  zoomFrame, nativeSizeScale, canZoom, clampView, zoomTo, panBy, doubleTap, isZoomed, onPicture,
  type Point, type ZoomView,
} from "../shared/lightbox-zoom.js";

const box = { width: 400, height: 800 };
const frame = zoomFrame({ width: 3200, height: 3200 }, box); // fits at 400x400

/** The point of the picture (at fitted scale) that sits under `at`. */
const under = (v: ZoomView, at: Point) => ({ x: (at.x - v.x) / v.scale, y: (at.y - v.y) / v.scale });
const near = (a: Point, b: Point) => {
  assert.ok(Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
};

describe("zoomFrame", () => {
  test("fits the image whole", () => {
    assert.deepEqual(frame.fit, { width: 400, height: 400 });
  });
  test("an image can be enlarged to its native size and no further", () => {
    assert.equal(frame.maxScale, 8);
    assert.equal(zoomFrame({ width: 12000, height: 12000 }, box).maxScale, 30);
    const small = zoomFrame({ width: 120, height: 80 }, box);
    assert.deepEqual(small.fit, { width: 120, height: 80 }); // its own size, not enlarged to fit
    assert.equal(small.maxScale, 1);
    assert.equal(canZoom(small), false);
    assert.deepEqual(doubleTap(REST, { x: 0, y: 0 }, small), REST);
  });
  test("a vector image is sharp at any size, so its own size is no limit", () => {
    const svg = zoomFrame({ width: 120, height: 80 }, box, true);
    assert.equal(svg.maxScale, VECTOR_MAX_SCALE);
    assert.equal(svg.fit.width, box.width);
  });
  test("an image with no size of its own fills the box", () => {
    assert.deepEqual(zoomFrame({ width: 0, height: 0 }, box).fit, box);
  });
});

test("nativeSizeScale stops at one pixel to one CSS pixel", () => {
  assert.equal(nativeSizeScale(3600, 400), 9);
  assert.equal(nativeSizeScale(320, 400), 1); // already stretched: no zoom
  assert.equal(nativeSizeScale(0, 400), 1); // no metadata yet
});

describe("zoomTo", () => {
  test("what is under the fingers stays there", () => {
    const at = { x: 60, y: -30 };
    const v = zoomTo(REST, 4, at, at, frame);
    assert.equal(v.scale, 4);
    near(under(v, at), under(REST, at));
  });
  test("a pinch whose midpoint moves carries the picture with it", () => {
    const start = zoomTo(REST, 4, { x: 0, y: 0 }, { x: 0, y: 0 }, frame);
    const v = zoomTo(start, 5, { x: 10, y: 10 }, { x: 50, y: 30 }, frame);
    near(under(v, { x: 50, y: 30 }), under(start, { x: 10, y: 10 }));
  });
  test("never past the limits, and back at fitted it is centered", () => {
    assert.equal(zoomTo(REST, 99, { x: 0, y: 0 }, { x: 0, y: 0 }, frame).scale, frame.maxScale);
    assert.deepEqual(zoomTo({ scale: 3, x: 200, y: 50 }, 0.4, { x: 0, y: 0 }, { x: 0, y: 0 }, frame), REST);
  });
});

describe("panning", () => {
  test("stops at the picture's edges", () => {
    const v = panBy({ scale: 4, x: 0, y: 0 }, 9999, -9999, frame);
    assert.deepEqual(v, { scale: 4, x: 600, y: -400 });
  });
  test("an axis that still fits stays centered", () => {
    const v = panBy({ scale: 1.5, x: 0, y: 0 }, 50, 50, frame);
    assert.deepEqual(v, { scale: 1.5, x: 50, y: 0 });
  });
  test("a fitted picture does not pan", () => {
    assert.deepEqual(clampView({ scale: 1, x: 30, y: 30 }, frame), REST);
  });
});

describe("doubleTap", () => {
  test("in, then out", () => {
    const v = doubleTap(REST, { x: 20, y: 20 }, frame);
    assert.equal(v.scale, DOUBLE_TAP_SCALE);
    assert.ok(isZoomed(v));
    assert.deepEqual(doubleTap(v, { x: 0, y: 0 }, frame), REST);
  });
  test("a long screenshot opens to the width of the screen", () => {
    const long = zoomFrame({ width: 400, height: 6400 }, box); // fits at 50x800
    assert.equal(doubleTap(REST, { x: 0, y: 0 }, long).scale, 8);
  });
});

test("onPicture tells the picture from the dark beside it", () => {
  assert.equal(onPicture({ x: 0, y: 190 }, frame), true);
  assert.equal(onPicture({ x: 0, y: 210 }, frame), false);
});
