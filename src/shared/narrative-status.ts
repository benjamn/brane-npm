/**
 * The awaiting glow: how a narrative whose agent is parked waiting for
 * direction — a blocking `listen`, or a `narrate({ wait: true })` — shows it.
 *
 * It is deliberately not a status word. LIVE / IDLE / DEAD say what the
 * session is; the glow says the agent is waiting on you, and it lights the
 * whole row (list card, switcher row, narrative header) from the inside, the
 * way padding would sit, so nothing moves when it comes and goes.
 *
 * The hue is allocated per device (`src/shared/glow-hues.ts`): chosen once,
 * as far as it can be from the hues of the other recently glowing narratives,
 * then kept, so the operator can learn sessions by color. 🎨 Recolor moves it
 * to a random hue still clear of the others.
 *
 * A daemon's row in the brane switcher wears the glows of the narratives
 * awaiting on it: one narrative, its ring, in its own hue (`multiAwaitingGlow`);
 * several, a pinwheel of their hues round the rim (`pinwheelGradient`), each
 * an equal length of it. `GET /api/status` lists
 * them as `awaiting`, and the row counts them as the undead (docs/sleep.md).
 *
 * The fact comes from the daemon's `awaiting` bit (src/daemon/awaiting.ts).
 * It is only honoured while bridged: a parked call cannot outlive its socket,
 * so an unbridged narrative claiming it is a stale client-side value.
 */

export function isAwaiting({ mcpConnected, awaiting }: { mcpConnected?: boolean | null; awaiting?: boolean | null }): boolean {
  return !!mcpConnected && !!awaiting;
}

/** An inset-only `box-shadow`, all glow and no line: every layer is blurred,
 *  none is a solid edge. Inset shadows take no layout space and never spill
 *  onto neighbours.
 *
 *  Near-opaque at the rim, fading inward. The hue is what tells sessions
 *  apart, and translucency over a dark row mixes it toward the background:
 *  the first version peaked at 0.45 alpha, and hues a quarter turn apart
 *  read as the same dim tint. OKLCH rather than HSL because equal HSL
 *  lightness is not equal brightness — yellow and cyan glared while blue and
 *  violet sank — so each layer holds lightness and chroma fixed and only the
 *  hue varies. */
export function awaitingGlow(h: number): string {
  return [
    `inset 0 0 3px 1px oklch(0.78 0.16 ${h} / 0.95)`,
    `inset 0 0 18px 2px oklch(0.74 0.15 ${h} / 0.55)`,
    `inset 0 0 40px 4px oklch(0.7 0.14 ${h} / 0.28)`,
    // The top edge reads a pixel thinner than the bottom, which has the
    // tab bar's hairline under it. A one-sided copy of the first layer
    // thickens the top alone: the negative spread grows the shadow's hole
    // past every edge, and the offset pulls it back to 1px below the top.
    `inset 0 4px 3px -3px oklch(0.78 0.16 ${h} / 0.95)`,
  ].join(", ");
}

/** The daemon reports the bit's edges as their own control message,
 *  `{ type: "awaiting", narrative, awaiting }` — never as a `status`, which an
 *  older app would read as the narrative's lifecycle status. Inside the app the
 *  root layout forwards them to the status listeners as these two words, so a
 *  screen needs one subscription for everything a row depends on. */
export const AWAITING_STATUS = "awaiting";
export const NOT_AWAITING_STATUS = "not_awaiting";

/** The glow of several awaiting narratives on one row — a daemon's in the
 *  brane switcher. One hue is {@link awaitingGlow}, the same ring the
 *  narrative's own card wears, as an inset `box-shadow`. Two or more are a
 *  pinwheel ({@link pinwheelGradient}), which a shadow cannot draw: the
 *  row renders it as a layer of its own, and this returns undefined for
 *  them, as for no hues, so the style can be spread in either way. */
export function multiAwaitingGlow(hues: number[]): string | undefined {
  return hues.length === 1 ? awaitingGlow(hues[0]) : undefined;
}

/** How much of each pinwheel slice holds its hue unmixed. The rest, split
 *  across the slice's two boundaries, blends into the neighbours: enough
 *  that the rim reads as one turning wheel, little enough that every hue
 *  still shows pure somewhere, however many there are. */
export const PINWHEEL_PLATEAU = 0.5;

/** The pinwheel's colors: the ring's brightest layer, rim-strength. The
 *  falloff inward is the mask's ({@link PINWHEEL_MASK}), not the color's. */
export const pinwheelColor = (h: number) => `oklch(0.78 0.16 ${h})`;

/**
 * The angle, clockwise from straight up as `conic-gradient` measures it, at
 * which a ray from the centre of a `width` × `height` box meets its rim `s`
 * along the perimeter, walking clockwise from the top edge's midpoint.
 * Unwrapped: `s` past the perimeter gives angles past 360, negative `s`
 * negative angles.
 */
export function perimeterAngle(s: number, width: number, height: number): number {
  const a = width / 2;
  const b = height / 2;
  const p = 4 * (a + b);
  const turns = Math.floor(s / p);
  let t = s - turns * p;
  let x: number;
  let y: number; // y grows downward, as on screen
  if (t < a) [x, y] = [t, -b];
  else if ((t -= a) < 2 * b) [x, y] = [a, t - b];
  else if ((t -= 2 * b) < 2 * a) [x, y] = [a - t, b];
  else if ((t -= 2 * a) < 2 * b) [x, y] = [-a, b - t];
  else [x, y] = [(t -= 2 * b) - a, -b];
  const deg = (Math.atan2(x, -y) * 180) / Math.PI;
  return (deg < 0 ? deg + 360 : deg) + turns * 360;
}

/**
 * Several hues as a pinwheel centred on a `width` × `height` row, for a
 * layer masked to the rim ({@link PINWHEEL_MASK}).
 *
 * The slices are equal lengths of *rim*, not equal angles. The earlier
 * version gave each hue an edge, so it ran out at four, and on a wide,
 * short row the top and bottom hues outweighed the sides several times
 * over. Equal angles would only move that problem: from the centre of a
 * 300 × 56 row the short ends subtend 21° each, and a degree near a long
 * edge's middle covers a thirtieth of the rim a degree near its corner
 * does. So the perimeter is cut into equal arcs, starting with the first
 * hue centred on the top edge, and each cut is projected back to the
 * angle it sits at. Two hues are then a top band and a bottom band, as
 * before; more share the rim evenly, with no limit.
 *
 * Interpolation is left to the default, which for `oklch` stops is OKLab:
 * a straight line between neighbours, never a detour round the hue wheel
 * through a third session's color.
 */
export function pinwheelGradient(hues: number[], width: number, height: number): string | undefined {
  if (hues.length === 0 || !(width > 0) || !(height > 0)) return undefined;
  const p = 2 * (width + height);
  const slice = p / hues.length;
  const half = (slice * PINWHEEL_PLATEAU) / 2;
  const from = perimeterAngle(-half, width, height);
  const deg = (s: number) => `${+(perimeterAngle(s, width, height) - from).toFixed(2)}deg`;
  const stops: string[] = [];
  hues.forEach((h, i) => {
    const c = pinwheelColor(h);
    stops.push(`${c} ${deg(i * slice - half)}`, `${c} ${deg(i * slice + half)}`);
  });
  // Back round to the first hue, so the last slice blends into it too.
  stops.push(`${pinwheelColor(hues[0])} ${deg(p - half)}`);
  return `conic-gradient(from ${+from.toFixed(2)}deg, ${stops.join(", ")})`;
}

/** One edge's fade for the pinwheel's mask: near-opaque at the rim, gone
 *  {@link PINWHEEL_REACH}px in. The stops follow the ring's layers — a bright
 *  line, a glow, a faint tail — so the pinwheel and a single narrative's
 *  ring read as the same light. It stops short of the ring's 40px tail: a
 *  switcher row is under 60px tall, and a tail that long from top and
 *  bottom meets in the middle, where the slices converge on the centre and
 *  their spokes would show as an X across the row's text. */
const fade = (side: string) =>
  `linear-gradient(to ${side}, rgba(0,0,0,0.95) 0, rgba(0,0,0,0.6) 2px, rgba(0,0,0,0.28) 7px, rgba(0,0,0,0.1) 14px, transparent ${PINWHEEL_REACH}px)`;

/** How far in from each edge the pinwheel shows. */
export const PINWHEEL_REACH = 22;

/** The pinwheel's mask: the four edges' fades, added, so only the rim shows
 *  and the middle of the row stays the row's own. */
export const PINWHEEL_MASK = ["bottom", "top", "right", "left"].map(fade).join(", ");
