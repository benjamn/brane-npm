import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { scrubIntent, seeksOnPress, SCRUB_SLOP } from "../shared/scrub-gesture.js";

describe("scrubIntent", () => {
  test("is pending until the touch moves past the slop either way", () => {
    assert.equal(scrubIntent(0, 0), "pending");
    assert.equal(scrubIntent(SCRUB_SLOP - 1, -(SCRUB_SLOP - 1)), "pending");
  });

  test("a sideways move scrubs, in either direction", () => {
    assert.equal(scrubIntent(SCRUB_SLOP, 0), "scrub");
    assert.equal(scrubIntent(-20, 5), "scrub");
  });

  test("an up or down move is the chat's scroll, never a seek", () => {
    assert.equal(scrubIntent(0, SCRUB_SLOP), "scroll");
    assert.equal(scrubIntent(3, -40), "scroll");
  });

  test("a diagonal exactly as tall as it is wide goes to the scroll", () => {
    assert.equal(scrubIntent(10, 10), "scroll");
    assert.equal(scrubIntent(-10, -10), "scroll");
  });
});

describe("seeksOnPress", () => {
  test("a mouse or pen's primary button seeks at once", () => {
    assert.equal(seeksOnPress("mouse", 0), true);
    assert.equal(seeksOnPress("pen", 0), true);
  });

  test("a touch waits to see whether it scrubs, scrolls or taps", () => {
    assert.equal(seeksOnPress("touch", 0), false);
  });

  test("any other button seeks nothing", () => {
    assert.equal(seeksOnPress("mouse", 2), false);
    assert.equal(seeksOnPress("mouse", 1), false);
  });
});
