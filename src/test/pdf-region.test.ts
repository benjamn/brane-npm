import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { sharpRegion, visibleRegion, covers, isCurrent, placeRegion, regionDensity, MAX_REGION_PIXELS } from "../shared/pdf-region.js";

const view = { left: 1000, top: 5000, width: 400, height: 800 };
const page = { left: 0, top: 4000, width: 2400, height: 3200 };

describe("sharpRegion", () => {
  test("is what's on screen plus a margin, relative to the page", () => {
    assert.deepEqual(visibleRegion(page, view), { left: 1000, top: 1000, width: 400, height: 800 });
    assert.deepEqual(sharpRegion(page, view), { left: 900, top: 800, width: 600, height: 1200 });
  });
  test("is cut to the page", () => {
    assert.deepEqual(sharpRegion({ ...page, top: 5400 }, view), { left: 900, top: 0, width: 600, height: 600 });
  });
  test("is nothing for a page off screen, even one within the margin", () => {
    assert.equal(sharpRegion({ ...page, top: 5900 }, view), null);
    assert.equal(sharpRegion({ ...page, top: 0 }, view), null);
  });
  test("doesn't grow with the zoom", () => {
    const r = sharpRegion({ left: 0, top: 0, width: 24000, height: 32000 }, { ...view, left: 9000, top: 9000 });
    assert.equal(r!.width * r!.height, 600 * 1200);
  });
});

test("a short scroll stays on the drawing and a long one leaves it", () => {
  const drawn = sharpRegion(page, view)!;
  assert.equal(covers(drawn, visibleRegion(page, { ...view, top: view.top + 150 })!), true);
  assert.equal(covers(drawn, visibleRegion(page, { ...view, top: view.top + 300 })!), false);
});

test("a drawing is out of date once the page is another width", () => {
  const drawn = sharpRegion(page, view)!;
  const needed = visibleRegion(page, view)!;
  assert.equal(isCurrent(page.width, drawn, page, needed), true);
  assert.equal(isCurrent(page.width / 2, drawn, page, needed), false);
  assert.equal(isCurrent(page.width, drawn, page, { ...needed, top: needed.top + 300 }), false);
});

test("placeRegion keeps a drawing over the same part of a resized page", () => {
  const drawn = { left: 900, top: 800, width: 600, height: 1200 };
  assert.deepEqual(placeRegion(2400, drawn, page), { left: 900, top: 4800, width: 600, height: 1200 });
  assert.deepEqual(placeRegion(2400, drawn, { left: 10, top: 2000, width: 1200, height: 1600 }), {
    left: 460, top: 2400, width: 300, height: 600,
  });
});

test("regionDensity is the screen's, within the canvas limit", () => {
  assert.equal(regionDensity({ left: 0, top: 0, width: 600, height: 1200 }, 3), 3);
  const huge = { left: 0, top: 0, width: 4000, height: 3000 };
  const d = regionDensity(huge, 3);
  assert.ok(d < 3 && huge.width * d * huge.height * d <= MAX_REGION_PIXELS + 1);
});
