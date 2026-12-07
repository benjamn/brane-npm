import { useEffect, useRef, useState } from "react";

/** Where a video was when ⛶ took it from the chat to the lightbox, so it
 *  carries on there rather than starting over. */
export interface VideoStart {
  time: number;
  playing: boolean;
}

/**
 * A video with as little player as will do: tap the picture to play or
 * pause, drag the thin bar along the bottom to seek, and ⛶ to go bigger:
 * in the chat that opens the lightbox (`onExpand`, carrying the position
 * along), and in the lightbox it is full screen (`fullscreen`). No native
 * controls on the page: the browser's are busy, linger after play starts,
 * and dim the frame while they show. In full screen they come back, as the
 * iPhone's system player has them anyway: that is where a scrubber and a
 * way out are wanted, and nothing else is on screen to crowd. The jukebox's dial went the same way for audio (docs/files-view.md);
 * a video has width to spare, so its scrubber is straight.
 *
 * A video that reaches its end goes straight back to the start and keeps
 * playing (`loop`, which the browser does without a gap); pausing is a tap.
 *
 * `#t=0.001` makes iOS paint the first frame instead of a blank box, and
 * `preload="metadata"` fetches only enough to size it, by range request
 * (`src/daemon/payload-serve.ts`). `playsInline` keeps iOS from taking it
 * fullscreen on play; the lightbox is the full screen.
 *
 * Every touch on the bar stays on the bar, so dragging it never also swipes
 * the chat's pane or the lightbox's image; every click on the player stays
 * on the player, so a tap in the lightbox plays rather than closes.
 */
export default function VideoPlayer({
  uri,
  label,
  videoStyle,
  onLoadedSize,
  onExpand,
  fullscreen,
  startAt,
}: {
  uri: string;
  label: string;
  /** Size and shape of the picture; the controls sit over it. */
  videoStyle?: React.CSSProperties;
  onLoadedSize?: (width: number, height: number) => void;
  /** What ⛶ does in the chat: open the lightbox, from here. */
  onExpand?: (start: VideoStart) => void;
  /** What ⛶ does in the lightbox: full screen. With neither, there is no ⛶. */
  fullscreen?: boolean;
  /** Where to pick up, once the video can seek. */
  startAt?: VideoStart | null;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isFull, setIsFull] = useState(false);
  const startRef = useRef(startAt ?? null);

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
      {!playing && (
        <div aria-hidden style={PLAY_BADGE_WRAP}>
          <svg width={44} height={44} viewBox="0 0 44 44">
            <circle cx={22} cy={22} r={22} fill="rgba(0, 0, 0, 0.45)" />
            <polygon points="17,13 17,31 32,22" fill="#fff" />
          </svg>
        </div>
      )}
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
        onTouchStart={stop}
        onTouchMove={stop}
        onTouchEnd={stop}
        onPointerDown={stop}
        style={SCRUBBER}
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

const SCRUBBER: React.CSSProperties = {
  position: "absolute",
  left: 8,
  bottom: 4,
  width: "calc(100% - 16px)",
  height: 16,
  margin: 0,
  accentColor: "#8fd4b4",
  cursor: "pointer",
  touchAction: "none",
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
