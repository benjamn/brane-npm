import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PINWHEEL_MASK,
  PINWHEEL_PLATEAU,
  awaitingGlow,
  isAwaiting,
  multiAwaitingGlow,
  perimeterAngle,
  pinwheelColor,
  pinwheelGradient,
} from "../shared/narrative-status.js";

describe("awaiting glow", () => {
  it("is honoured only while bridged", () => {
    assert.equal(isAwaiting({ mcpConnected: true, awaiting: true }), true);
    assert.equal(isAwaiting({ mcpConnected: true, awaiting: false }), false);
    // A parked call cannot outlive its socket: a stale bit is not a fact.
    assert.equal(isAwaiting({ mcpConnected: false, awaiting: true }), false);
    assert.equal(isAwaiting({}), false);
  });

  it("is inset only, so it takes no layout and never spills", () => {
    for (const layer of awaitingGlow(271).split(/,\s*(?=inset)/)) {
      assert.match(layer, /^inset /);
    }
  });

  it("wears the hue it is given", () => {
    for (const h of [0, 90, 271, 359]) {
      for (const layer of awaitingGlow(h).split(/,\s*(?=inset)/)) {
        assert.match(layer, new RegExp(`oklch\\([\\d.]+ [\\d.]+ ${h} /`));
      }
    }
  });
});

describe("awaiting glow layers", () => {
  // The layers centred on the box, i.e. all but the one-sided top band.
  const centred = (h: number) => awaitingGlow(h).split(/,\s*(?=inset)/).filter((l) => l.startsWith("inset 0 0 "));

  it("are near-opaque at the rim, so the hue survives a dark row", () => {
    const alphas = centred(271).map((l) => Number(/\/ ([\d.]+)\)/.exec(l)![1]));
    assert.ok(alphas[0] >= 0.9, `rim alpha ${alphas[0]}`);
    for (let i = 1; i < alphas.length; i++) assert.ok(alphas[i] < alphas[i - 1], `alphas ${alphas}`);
  });

  it("hold lightness and chroma fixed across hues", () => {
    const lc = (h: number) => awaitingGlow(h).replace(new RegExp(` ${h} /`, "g"), " H /");
    for (const h of [0, 90, 180, 271]) assert.equal(lc(h), lc(0));
  });

  it("are all blurred: no solid edge line", () => {
    for (const layer of awaitingGlow(271).split(/,\s*(?=inset)/)) {
      const [, , blur] = layer.replace(/^inset /, "").split(" ");
      assert.notEqual(blur, "0", layer);
    }
  });

  it("thicken the top edge by one pixel, and only the top", () => {
    const [top] = awaitingGlow(271).split(/,\s*(?=inset)/).filter((l) => !l.startsWith("inset 0 0 "));
    const [, y, blur, spread] = top.replace(/^inset /, "").split(" ").map(parseFloat);
    // The hole, grown by -spread on every side, sits y + spread below the
    // top, and -spread past the sides, out of the blur's reach.
    assert.equal(y + spread, 1);
    assert.ok(-spread >= blur, top);
  });
});

describe("several awaiting narratives on one row", () => {
  // A daemon's row in the brane switcher: its undead, as a pinwheel.
  const W = 300;
  const H = 56;
  const P = 2 * (W + H);
  const parse = (g: string) => {
    const m = /^conic-gradient\(from (-?[\d.]+)deg, (.*)\)$/.exec(g)!;
    const stops = m[2].split(/,\s*(?=oklch)/).map((st) => {
      const [, h, a] = /^oklch\([\d.]+ [\d.]+ (\d+)\) (-?[\d.]+)deg$/.exec(st)!;
      return { hue: Number(h), at: Number(a) };
    });
    return { from: Number(m[1]), stops };
  };
  // Where on the rim an angle (absolute, clockwise from up) lands: the
  // inverse of perimeterAngle, by bisection, since it is monotone.
  const rimAt = (deg: number) => {
    let lo = -P;
    let hi = 2 * P;
    for (let i = 0; i < 80; i++) {
      const mid = (lo + hi) / 2;
      if (perimeterAngle(mid, W, H) < deg) lo = mid;
      else hi = mid;
    }
    return lo;
  };

  it("is nothing for none, the narrative's own ring for one, and a pinwheel layer for more", () => {
    assert.equal(multiAwaitingGlow([]), undefined);
    assert.equal(multiAwaitingGlow([271]), awaitingGlow(271));
    assert.equal(multiAwaitingGlow([10, 200]), undefined);
    assert.equal(pinwheelGradient([], W, H), undefined);
    assert.equal(pinwheelGradient([10, 200], 0, H), undefined);
  });

  it("walks the rim clockwise from the top edge's middle", () => {
    const at = (s: number) => perimeterAngle(s, W, H);
    assert.equal(at(0), 0);
    assert.equal(Math.round(at(W / 2 + H / 2)), 90); // the right edge's middle
    assert.equal(Math.round(at(W + H)), 180); // the bottom's
    assert.equal(Math.round(at(1.5 * W + 1.5 * H)), 270); // the left's
    assert.equal(Math.round(at(P)), 360);
    assert.equal(Math.round(at(-(W / 2 + H / 2))), -90);
    for (let s = -P; s < 2 * P; s += 7) assert.ok(at(s + 7) > at(s), `not monotone at ${s}`);
  });

  it("shows every hue, however many there are", () => {
    for (const n of [2, 3, 5, 8, 12]) {
      const hues = Array.from({ length: n }, (_, i) => i * 29);
      const shown = new Set(parse(pinwheelGradient(hues, W, H)!).stops.map((s) => s.hue));
      assert.deepEqual([...shown].sort((a, b) => a - b), hues);
    }
  });

  it("gives each hue an equal length of rim, not an equal angle", () => {
    for (const n of [2, 3, 5, 7]) {
      const hues = Array.from({ length: n }, (_, i) => 40 * i);
      const { from, stops } = parse(pinwheelGradient(hues, W, H)!);
      // Each hue's plateau, then the boundary half-way across the blend.
      const plateaus = hues.map((_, i) => rimAt(from + stops[2 * i + 1].at) - rimAt(from + stops[2 * i].at));
      for (const len of plateaus) assert.ok(Math.abs(len - (P / n) * PINWHEEL_PLATEAU) < 0.5, `n=${n}: ${plateaus}`);
      const starts = hues.map((_, i) => rimAt(from + stops[2 * i].at));
      for (let i = 1; i < n; i++) assert.ok(Math.abs(starts[i] - starts[i - 1] - P / n) < 0.5, `n=${n}: ${starts}`);
      // Equal angles would not have been: the slices' angular widths differ.
      if (n > 2) {
        const widths = hues.map((_, i) => stops[2 * i + 1].at - stops[2 * i].at);
        assert.ok(Math.max(...widths) - Math.min(...widths) > 10, `n=${n}: ${widths}`);
      }
    }
  });

  it("centres the first hue on the top edge, so two are a top band and a bottom band", () => {
    const { from, stops } = parse(pinwheelGradient([10, 200], W, H)!);
    const mid = (i: number) => rimAt(from + (stops[2 * i].at + stops[2 * i + 1].at) / 2);
    assert.ok(Math.abs(rimAt(from + stops[0].at) + rimAt(from + stops[1].at)) < 0.5);
    assert.ok(Math.abs(mid(1) - (W + H)) < 0.5, `second hue centred at ${mid(1)}`);
  });

  it("turns once, ending on the first hue so the last slice blends into it", () => {
    const { stops } = parse(pinwheelGradient([10, 120, 250], W, H)!);
    assert.equal(stops[0].at, 0);
    assert.equal(stops.at(-1)!.at, 360);
    assert.equal(stops.at(-1)!.hue, 10);
    for (let i = 1; i < stops.length; i++) assert.ok(stops[i].at > stops[i - 1].at, JSON.stringify(stops));
  });

  it("wears the ring's rim color, hue for hue", () => {
    const rim = /oklch\(([\d.]+) ([\d.]+) 123 \//.exec(awaitingGlow(123))!;
    assert.equal(pinwheelColor(123), `oklch(${rim[1]} ${rim[2]} 123)`);
  });

  it("is masked to the rim on all four sides, and gone by the middle", () => {
    const fades = PINWHEEL_MASK.split(/,\s*(?=linear-gradient)/);
    assert.deepEqual(fades.map((f) => /to (\w+)/.exec(f)![1]).sort(), ["bottom", "left", "right", "top"]);
    for (const f of fades) {
      assert.match(f, /rgba\(0,0,0,0\.9\d*\) 0,/);
      // Short of the middle, top and bottom, where the slices converge.
      assert.ok(Number(/transparent (\d+)px\)$/.exec(f)![1]) < H / 2, f);
    }
  });
});
