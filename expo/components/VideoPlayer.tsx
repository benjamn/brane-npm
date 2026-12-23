import { useEffect, useRef, useState } from "react";
import { clampFraction, elapsedFraction } from "@shared/audio-dial";
import { scrubIntent, seeksOnPress, type ScrubIntent } from "@shared/scrub-gesture";

/** Where a video was when ⛶ took it from the chat to the lightbox, so it
 *  carries on there rather than starting over. */
export interface VideoStart {
  time: number;
  playing: boolean;
}

/**
 * A video with as little player as will do: tap the picture to play or
 * pause, drag along the bottom edge to seek, and ⛶ to go bigger:
 * in the chat that opens the lightbox (`onExpand`, carrying the position
 * along), and in the lightbox it is full screen (`fullscreen`). No native
 * controls on the page: the browser's are busy, linger after play starts,
 * and dim the frame while they show. In full screen they come back, as the
 * iPhone's system player has them anyway: that is where a scrubber and a
 * way out are wanted, and nothing else is on screen to crowd. The jukebox's
 * dial went the same way for audio (docs/files-view.md); a video has width
 * to spare, so its scrubber is straight.
 *
 * The scrubber covers none of the picture. It is a thin white line just
 * below the frame's bottom edge, starting flush with its left edge, that
 * creeps from left to right as the video plays, reaching the right edge at
 * the end. It is the lower half of a round-ended pill centred on the edge,
 * and a white radial bloom marks its end: the playhead, which the line
 * alone loses where the video's bottom is white. Neither is drawn on the
 * picture; past its corners, at either end, the bloom is whole.
 * Before the video has played there is no line at all, so a thumbnail is
 * only its picture. The playhead moves every animation frame while
 * playing, not at `timeupdate`'s few hertz, so the creep is smooth.
 * Seeking is a transparent 30px band straddling the bottom edge: a tap
 * jumps, a drag scrubs (on iOS a range input moves only from its thumb).
 * The range input is still there, unseen, for the keyboard and screen
 * readers; a drag or keyboard focus thickens the line.
 *
 * A video that reaches its end goes straight back to the start and keeps
 * playing (`loop`, which the browser does without a gap); pausing is a tap.
 *
 * `#t=0.001` makes iOS paint the first frame instead of a blank box, and
 * `preload="metadata"` fetches only enough to size it, by range request
 * (`src/daemon/payload-serve.ts`). `playsInline` keeps iOS from taking it
 * fullscreen on play; the lightbox is the full screen.
 *
 * Every touch on the band stays on the band, so dragging it never also
 * swipes the chat's pane or the lightbox's image, but a touch that moves up
 * or down is the chat's scroll and seeks nothing (`scrubIntent`). Every
 * click on the player stays on the player, so a tap in the lightbox plays
 * rather than closes.
 */
export default function VideoPlayer({
  uri,
  label,
  videoStyle,
  onLoadedSize,
  onExpand,
  fullscreen,
  startAt,
  onError,
  videoRef,
  bare,
}: {
  uri: string;
  label: string;
  /** Size and shape of the picture; ▶ and ⛶ sit over it, the scrubber
   *  along its bottom edge. */
  videoStyle?: React.CSSProperties;
  onLoadedSize?: (width: number, height: number) => void;
  /** What ⛶ does in the chat: open the lightbox, from here. */
  onExpand?: (start: VideoStart) => void;
  /** What ⛶ does in the lightbox: full screen. With neither, there is no ⛶. */
  fullscreen?: boolean;
  /** Where to pick up, once the video can seek. */
  startAt?: VideoStart | null;
  /** The browser can't play it: damaged, or a codec it lacks. */
  onError?: () => void;
  /** Handed the `<video>`, for the lightbox to zoom. */
  videoRef?: { current: HTMLImageElement | HTMLVideoElement | null };
  /** Only the picture: no ▶, ⛶ or scrubber over it, while it is zoomed. A
   *  tap still plays or pauses. */
  bare?: boolean;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!videoRef) return;
    const v = ref.current;
    videoRef.current = v;
    // An image that took this video's place has already put itself here.
    return () => { if (videoRef.current === v) videoRef.current = null; };
  }, [videoRef]);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isFull, setIsFull] = useState(false);
  const startRef = useRef(startAt ?? null);
  const lineRef = useRef<HTMLDivElement>(null);
  /** A touch on the seek band that hasn't yet said whether it scrubs,
   *  scrolls or taps (`scrubIntent`), and what it said once it has. */
  const touchRef = useRef<{ id: number; x: number; y: number; intent: ScrubIntent } | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const [keyFocus, setKeyFocus] = useState(false);

  // The line's reach: where the playhead is, written straight to its `--p`,
  // outside React, since it changes every frame while the video plays.
  useEffect(() => {
    const v = ref.current;
    const line = lineRef.current;
    if (!v || !line) return;
    let raf = 0;
    const paint = () => {
      line.style.setProperty("--p", String(elapsedFraction(v.currentTime, v.duration)));
      // `#t=0.001` puts an unplayed video a hair past 0: not yet a line.
      line.style.setProperty("--shown", v.currentTime > LINE_MIN_TIME ? "1" : "0");
    };
    const tick = () => {
      paint();
      raf = v.paused ? 0 : requestAnimationFrame(tick);
    };
    const run = () => {
      if (!raf) raf = requestAnimationFrame(tick);
    };
    const listeners: [string, () => void][] = [
      ["play", run],
      ["pause", paint],
      ["seeking", paint],
      ["seeked", paint],
      ["durationchange", paint],
    ];
    for (const [type, fn] of listeners) v.addEventListener(type, fn);
    if (!v.paused) run();
    return () => {
      cancelAnimationFrame(raf);
      for (const [type, fn] of listeners) v.removeEventListener(type, fn);
    };
  }, []);

  const seekAt = (clientX: number, strip: HTMLElement) => {
    const v = ref.current;
    if (!v || !(duration > 0)) return;
    const box = strip.getBoundingClientRect();
    const t = clampFraction((clientX - box.left) / box.width) * duration;
    v.currentTime = t;
    setTime(t);
  };
  const endScrub = () => setScrubbing(false);

  useEffect(() => {
    if (!fullscreen || typeof document === "undefined") return;
    const sync = () => setIsFull(!!ref.current && document.fullscreenElement === ref.current);
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, [fullscreen]);

  const toggle = () => {
    const v = ref.current;
    // In full screen the native controls own the clicks.
    if (!v || isFull) return;
    if (v.paused) v.play().catch(() => {});
    else v.pause();
  };
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  /** The `<video>` goes full screen with the browser's own controls:
   *  `webkitEnterFullscreen` on an iPhone (the system player, which turns
   *  with the phone), `requestFullscreen` elsewhere, with `controls` set for
   *  as long as it lasts. A wide video also asks for landscape where the
   *  browser allows it (Android, in full screen), and gives the orientation
   *  back on the way out. Rotating changes nothing else: the same element
   *  keeps playing where it was, full screen or not. */
  const enterFullscreen = () => {
    const v = ref.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (!v) return;
    if (typeof v.requestFullscreen !== "function") {
      try { v.webkitEnterFullscreen?.(); } catch { /* not ready: metadata still loading */ }
      return;
    }
    v.requestFullscreen()
      .then(() => {
        const orientation = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
        if (v.videoWidth > v.videoHeight) orientation?.lock?.("landscape").catch(() => {});
        const exit = () => {
          if (document.fullscreenElement) return;
          document.removeEventListener("fullscreenchange", exit);
          try { screen.orientation?.unlock?.(); } catch { /* not locked */ }
        };
        document.addEventListener("fullscreenchange", exit);
      })
      .catch(() => {});
  };

  return (
    <div onClick={stop} role="group" aria-label={label} style={WRAP}>
      <video
        ref={ref}
        src={`${uri}#t=0.001`}
        playsInline
        loop
        controls={isFull}
        preload="metadata"
        role="button"
        tabIndex={0}
        aria-label={playing ? "Pause" : "Play"}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === " " || e.key === "Enter") {
            e.preventDefault();
            toggle();
          }
        }}
        onError={onError}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onDurationChange={(e) => setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)}
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          if (v.videoWidth > 0 && v.videoHeight > 0) onLoadedSize?.(v.videoWidth, v.videoHeight);
          const start = startRef.current;
          startRef.current = null;
          if (start) {
            if (start.time > 0) v.currentTime = start.time;
            if (start.playing) v.play().catch(() => {});
          }
        }}
        style={{
          display: "block",
          maxWidth: "100%",
          backgroundColor: "#000",
          cursor: "pointer",
          outline: "none",
          ...videoStyle,
        }}
      />
      {!playing && !bare && (
        <div aria-hidden style={PLAY_BADGE_WRAP}>
          <svg width={44} height={44} viewBox="0 0 44 44">
            <circle cx={22} cy={22} r={22} fill="rgba(0, 0, 0, 0.45)" />
            <polygon points="17,13 17,31 32,22" fill="#fff" />
          </svg>
        </div>
      )}
      {/* Hidden rather than unmounted: the line is painted through its ref. */}
      <div style={{ display: "contents", visibility: bare ? "hidden" : undefined }}>
      <div ref={lineRef} aria-hidden style={{ ...SCRUBBER, ...(scrubbing || keyFocus ? SCRUBBER_ACTIVE : null) }}>
        <div style={{ ...LINE, ...(scrubbing || keyFocus ? LINE_ACTIVE : null) }} />
        <div style={{ ...BLOOM, ...(scrubbing || keyFocus ? BLOOM_ACTIVE : null) }} />
      </div>
      <div
        aria-hidden
        onPointerDown={(e) => {
          e.stopPropagation();
          if (!(duration > 0)) return;
          if (e.pointerType === "touch") {
            touchRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, intent: "pending" };
            return;
          }
          if (!seeksOnPress(e.pointerType, e.button)) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          setScrubbing(true);
          seekAt(e.clientX, e.currentTarget);
        }}
        onPointerMove={(e) => {
          const touch = touchRef.current;
          if (touch && touch.id === e.pointerId) {
            if (touch.intent === "pending") {
              touch.intent = scrubIntent(e.clientX - touch.x, e.clientY - touch.y);
              if (touch.intent === "scrub") {
                e.currentTarget.setPointerCapture(e.pointerId);
                setScrubbing(true);
              }
            }
            if (touch.intent === "scrub") seekAt(e.clientX, e.currentTarget);
            return;
          }
          if (e.currentTarget.hasPointerCapture(e.pointerId)) seekAt(e.clientX, e.currentTarget);
        }}
        onPointerUp={(e) => {
          const touch = touchRef.current;
          // A touch that lifted before it moved is a tap: it seeks to where it lifted.
          if (touch && touch.id === e.pointerId && touch.intent === "pending") seekAt(e.clientX, e.currentTarget);
          touchRef.current = null;
          endScrub();
        }}
        onPointerCancel={() => {
          // The browser took the touch for the chat's scroll: nothing seeks.
          touchRef.current = null;
          endScrub();
        }}
        onLostPointerCapture={endScrub}
        onTouchStart={stop}
        onTouchMove={stop}
        onTouchEnd={stop}
        style={SEEK_STRIP}
      />
      <input
        type="range"
        aria-label="Seek"
        min={0}
        max={duration || 0}
        step="any"
        value={Math.min(time, duration || 0)}
        disabled={!(duration > 0)}
        onChange={(e) => {
          const t = Number(e.currentTarget.value);
          setTime(t);
          if (ref.current) ref.current.currentTime = t;
        }}
        onFocus={(e) => {
          let visible = true;
          try { visible = e.currentTarget.matches(":focus-visible"); } catch { /* older engine: show it */ }
          setKeyFocus(visible);
        }}
        onBlur={() => setKeyFocus(false)}
        style={SEEK_INPUT}
      />
      {(onExpand || fullscreen) && (
        <button
          type="button"
          aria-label="Full screen"
          onClick={() => {
            const v = ref.current;
            if (onExpand) {
              const start = { time: v?.currentTime ?? 0, playing: !!v && !v.paused };
              v?.pause();
              onExpand(start);
            } else {
              enterFullscreen();
            }
          }}
          style={EXPAND}
        >
          ⛶
        </button>
      )}
      </div>
    </div>
  );
}

const WRAP: React.CSSProperties = { position: "relative", lineHeight: 0, maxWidth: "100%" };

const PLAY_BADGE_WRAP: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  pointerEvents: "none",
};

/** Seconds of playhead before there is any line to show. */
const LINE_MIN_TIME = 0.05;

/** The line's thickness below the edge, and the radius of its round ends:
 *  the lower half of a pill centred on the edge. Thicker while scrubbing. */
const LINE_CAP = 1;
const LINE_CAP_ACTIVE = 2;

/** The bloom's radius: how far its light reaches from its centre. */
const BLOOM_R = 9;
const BLOOM_SCALE_ACTIVE = 1.4;

/** How far the scrubber's layer reaches past the frame on every side of
 *  its bottom edge: room for the largest bloom, centred on a corner. */
const SCRUBBER_BLEED = Math.ceil(BLOOM_R * BLOOM_SCALE_ACTIVE);

/** The line and its bloom, in a layer centred on the frame's bottom edge
 *  that reaches `SCRUBBER_BLEED` past it on the left, the right and below.
 *  Its clip cuts out the picture's own rectangle and nothing else, so
 *  nothing is drawn on the picture, but past its corners, where there is
 *  no picture above the edge, the bloom is whole. Its `--p` (where the
 *  playhead is) and `--shown` (whether the video has played) are written
 *  by the playhead loop, not by React, which owns every property itself. */
const SCRUBBER: React.CSSProperties = {
  position: "absolute",
  left: -SCRUBBER_BLEED,
  right: -SCRUBBER_BLEED,
  top: `calc(100% - ${SCRUBBER_BLEED}px)`,
  height: 2 * SCRUBBER_BLEED,
  pointerEvents: "none",
  clipPath: `polygon(0 0, ${SCRUBBER_BLEED}px 0, ${SCRUBBER_BLEED}px ${SCRUBBER_BLEED}px, calc(100% - ${SCRUBBER_BLEED}px) ${SCRUBBER_BLEED}px, calc(100% - ${SCRUBBER_BLEED}px) 0, 100% 0, 100% 100%, 0 100%)`,
  opacity: "var(--shown, 0)",
  transition: "opacity 300ms ease",
};
/** Scrubbing or keyboard focus: shown even before the video has played,
 *  since it is the only sign of where the focus is. */
const SCRUBBER_ACTIVE: React.CSSProperties = { opacity: 1 };

/** How far the line reaches from the frame's left edge: the playhead, from
 *  `--p` in [0, 1], across the frame's width (the layer's, less its bleed). */
const REACH = `calc(var(--p, 0) * (100% - ${2 * SCRUBBER_BLEED}px))`;

/** The frame's width, inside the scrubber's layer. */
const FRAME_WIDTH = `calc(100% - ${2 * SCRUBBER_BLEED}px)`;

/** The line, just below the frame's bottom edge, from its left edge to the
 *  playhead: the lower half of a round-ended pill centred on the edge. Its
 *  right end's rounding is centred on the playhead itself, so it reaches a
 *  cap's radius past it: a 1px rounding is too small to see, and an end
 *  centred a radius short of the tip reads as off-centre. Never past the
 *  frame's right edge, though: at the very end it stops flush with it. */
const LINE: React.CSSProperties = {
  position: "absolute",
  left: SCRUBBER_BLEED,
  top: SCRUBBER_BLEED,
  width: `min(${REACH} + ${LINE_CAP}px, ${FRAME_WIDTH})`,
  height: LINE_CAP,
  borderBottomLeftRadius: LINE_CAP,
  borderBottomRightRadius: LINE_CAP,
  background: "#fff",
  transition: "height 120ms ease",
};
/** Scrubbing or keyboard focus: thicker. */
const LINE_ACTIVE: React.CSSProperties = {
  width: `min(${REACH} + ${LINE_CAP_ACTIVE}px, ${FRAME_WIDTH})`,
  height: LINE_CAP_ACTIVE,
  borderBottomLeftRadius: LINE_CAP_ACTIVE,
  borderBottomRightRadius: LINE_CAP_ACTIVE,
};

/** A radial white bloom on the playhead, so the playhead shows even where
 *  the video's bottom edge is white and the line is lost against it. A
 *  circle centred on the playhead, the centre of the line's round end, so
 *  the two are concentric; the layer's clip leaves only what is off the picture: its
 *  lower half, and at the corners its upper half too. */
const BLOOM: React.CSSProperties = {
  position: "absolute",
  top: SCRUBBER_BLEED - BLOOM_R,
  left: `calc(${SCRUBBER_BLEED - BLOOM_R}px + ${REACH})`,
  width: 2 * BLOOM_R,
  height: 2 * BLOOM_R,
  background: `radial-gradient(circle ${BLOOM_R}px, rgba(255, 255, 255, 0.85) 0, rgba(255, 255, 255, 0.3) 50%, rgba(255, 255, 255, 0) 100%)`,
  transition: "transform 120ms ease",
};
const BLOOM_ACTIVE: React.CSSProperties = {
  transform: `scale(${BLOOM_SCALE_ACTIVE})`,
};

/** Where a pointer seeks, unseen: a band straddling the frame's bottom
 *  edge, so a drag that starts on the line (which is below the edge) or a
 *  little above it lands. It reaches no further below than the chat's gap
 *  to the download link. */
const SEEK_STRIP_ABOVE = 22;
const SEEK_STRIP_BELOW = 8;
const SEEK_STRIP: React.CSSProperties = {
  position: "absolute",
  left: 0,
  right: 0,
  bottom: -SEEK_STRIP_BELOW,
  height: SEEK_STRIP_ABOVE + SEEK_STRIP_BELOW,
  cursor: "pointer",
  // The chat keeps its vertical scroll here; sideways is the scrub's.
  touchAction: "pan-y",
};

/** The range input, for the keyboard and screen readers only. */
const SEEK_INPUT: React.CSSProperties = {
  position: "absolute",
  left: 0,
  bottom: 0,
  width: "100%",
  height: 18,
  margin: 0,
  opacity: 0,
  pointerEvents: "none",
};

const EXPAND: React.CSSProperties = {
  position: "absolute",
  top: 6,
  right: 6,
  width: 28,
  height: 28,
  padding: 0,
  border: "none",
  borderRadius: 14,
  backgroundColor: "rgba(0, 0, 0, 0.45)",
  color: "#fff",
  fontSize: 15,
  lineHeight: "28px",
  cursor: "pointer",
};
