import { useCallback, useEffect, useRef, useState, type CSSProperties, type MutableRefObject } from "react";
import { View, Text, Image, Pressable, Modal, StyleSheet, Platform } from "react-native";
import { galleryPosition, swipeStep, keyStep, TAP_SLOP } from "@shared/lightbox-gallery";
import {
  REST, DOUBLE_TAP_MS, DOUBLE_TAP_SLOP,
  zoomFrame, nativeSizeScale, canZoom, zoomTo, panBy, doubleTap, isZoomed, onPicture,
  type Point, type ZoomFrame, type ZoomView,
} from "@shared/lightbox-zoom";
import { isVideoPayloadUrl as isVideoUrl, servedPath } from "@shared/payload-inline";
import { touchPoint } from "@shared/touch-point";
import { downloadNameFor, downloadUrl } from "@/lib/download";
import VideoPlayer, { type VideoStart } from "./VideoPlayer";

/**
 * A full-screen image or video, and a way to step to the ones either side.
 *
 * `gallery` is the ordered list the open item belongs to (for the chat,
 * every image and video in the narrative, oldest first: see
 * `src/shared/lightbox-gallery.ts`). When `uri` is in it, a horizontal swipe,
 * a tap on the left or right edge, and the ← / → keys move to its neighbors
 * without closing, and a counter says where you are. There are no arrow
 * buttons: they covered the picture. An image that isn't in the gallery (a
 * hidden file, or any before the list has loaded) shows alone. The Files view opens its images and
 * videos here and nowhere else, with their folder as the gallery.
 *
 * An image or a video zooms in place, and the page never does: pinch, double-tap, a
 * trackpad pinch, or the wheel with ctrl or ⌘ (`useLightboxZoom`). While it is
 * zoomed a drag pans it, and swipes and edge taps don't step; at rest they
 * do again. A video has no double-tap, since a tap plays or pauses it, and
 * hides its controls while zoomed. Everything opens at rest. A single tap on the picture, to step
 * or to close, waits to see that a second isn't coming; beside it, it acts at
 * once.
 *
 * A video plays in `VideoPlayer`, the chat's own minimal player, larger: a
 * tap on it plays or pauses rather than closing, dragging along its bottom
 * edge seeks rather than swiping, and its ⛶ is the browser's own full
 * screen. It sits over the backdrop rather than in it, so a tap beside it
 * still closes. Stepping away unmounts it, which stops it.
 *
 * Tapping anywhere else closes it, and so does Esc (RNW's `Modal` maps it to
 * `onRequestClose`). The backdrop is a surface, not a control, so it stays
 * out of the tab order; the ✕ is the keyboard's way out.
 */
export default function Lightbox({
  uri,
  gallery,
  start,
  onNavigate,
  onClose,
}: {
  /** The image to show; `null` closes the lightbox. */
  uri: string | null;
  gallery: readonly string[];
  /** Where a video opened from the chat's ⛶ was, so it carries on here. */
  start?: (VideoStart & { uri: string }) | null;
  onNavigate: (uri: string) => void;
  onClose: () => void;
}) {
  const { index, count, prev, next } = uri !== null
    ? galleryPosition(gallery, uri)
    : { index: -1, count: 0, prev: null, next: null };

  // Keys, while open. Capture phase on window, so the chat's own
  // document-level key handling never sees an arrow meant for the lightbox.
  useEffect(() => {
    if (Platform.OS !== "web" || uri === null) return;
    const handler = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      // A focused scrubber keeps its arrows: there they seek.
      if ((e.target as HTMLElement | null)?.tagName === "INPUT") return;
      const step = keyStep(e.key);
      if (step === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const target = step < 0 ? prev : next;
      if (target) onNavigate(target);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [uri, prev, next, onNavigate]);

  // Fetch the neighboring images ahead of time, so a step shows the image at
  // once rather than a black screen while it downloads. Never a video: that
  // would download the whole file; its player fetches only its metadata.
  useEffect(() => {
    for (const neighbor of [prev, next]) {
      if (neighbor && !isVideoUrl(neighbor)) Image.prefetch(neighbor).catch(() => {});
    }
  }, [prev, next]);

  const video = uri !== null && isVideoUrl(uri);
  // Which one failed, not whether one did, so a step starts afresh.
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const failed = uri !== null && failedUri === uri;
  // Forgotten on leaving it, so coming back tries again.
  useEffect(() => () => setFailedUri(null), [uri]);

  // A touch that travelled is a swipe (or an abandoned one), never a tap: it
  // must not also close the lightbox or step from an edge. Judged during the
  // move, so it's settled before any press fires on release.
  const touchStartRef = useRef<Point | null>(null);
  const movedRef = useRef(false);
  const { boxRef, mediaRef, setRoot, zoomed, pictureTap } = useLightboxZoom({
    uri,
    enabled: uri !== null && !failed,
    movedRef,
  });

  // Swipes. React handlers, not native ones, so the video player's seek band
  // can keep a touch to itself with `stopPropagation`.
  const touchHandlers = {
    onTouchStart: (e: any) => {
      // A second finger makes it a pinch, which never turns the page. A
      // zoomed image's one finger pans.
      const single = e.nativeEvent.touches.length === 1;
      if (single) movedRef.current = false;
      touchStartRef.current = single && !zoomed ? touchPoint(e) : null;
    },
    onTouchMove: (e: any) => {
      const from = touchStartRef.current;
      if (!from) return;
      const to = touchPoint(e);
      if (Math.abs(to.x - from.x) > TAP_SLOP || Math.abs(to.y - from.y) > TAP_SLOP) {
        movedRef.current = true;
      }
    },
    onTouchEnd: (e: any) => {
      const from = touchStartRef.current;
      touchStartRef.current = null;
      if (!from) return;
      const to = touchPoint(e);
      const step = swipeStep(to.x - from.x, to.y - from.y);
      const target = step < 0 ? prev : step > 0 ? next : null;
      if (target) onNavigate(target);
    },
    onTouchCancel: () => { touchStartRef.current = null; },
  };
  const ifTapped = (fn: (e: any) => void) => (e: any) => {
    if (movedRef.current) movedRef.current = false;
    else fn(e);
  };

  // An edge lies over the picture when the picture is wide, so a tap there
  // may be half of a double-tap too.
  const edgeTap = (e: any, target: string | null) => {
    const step = () => { if (target) onNavigate(target); };
    if (video || failed) step();
    else pictureTap(e.nativeEvent, step);
  };

  const inGallery = index >= 0 && count > 1;

  return (
    <Modal visible={uri !== null} transparent animationType="fade" onRequestClose={onClose}>
      <View ref={setRoot as any} style={styles.root} {...touchHandlers}>
        <Pressable
          style={styles.backdrop}
          tabIndex={-1}
          onPress={ifTapped((e) => {
            if (video || failed) onClose();
            else pictureTap(e.nativeEvent, onClose);
          })}
        >
          {uri && !video && !failed && (
            // The box holds still while the image in it is transformed, so
            // the zoom always has something fixed to measure from.
            <div ref={boxRef} style={IMAGE_BOX}>
              <img
                key={uri}
                ref={(el) => { mediaRef.current = el; }}
                src={uri}
                alt={inGallery ? `Image ${index + 1} of ${count}` : "Image"}
                draggable={false}
                onError={() => setFailedUri(uri)}
                style={isVector(uri) ? VECTOR_IMAGE : IMAGE}
              />
            </div>
          )}
          {(video || failed) && <View style={styles.image} />}
          <Text style={[styles.caption, zoomed && styles.captionHidden]} aria-live="polite">
            {`${inGallery ? `${index + 1} / ${count} · ` : ""}${video ? "Tap outside to close" : inGallery ? "Tap to close" : "Tap anywhere to close"}`}
          </Text>
        </Pressable>
        {/* Tap an edge to step. Invisible, so nothing covers the picture;
            under the video layer, so a tap on a video plays it and its bar
            still seeks. At either end of the gallery the edge does nothing
            rather than close. Gone while zoomed, where a drag there pans. */}
        {inGallery && !zoomed && (
          <>
            <Pressable
              role="button"
              aria-label="Previous"
              aria-disabled={!prev}
              style={[styles.edge, styles.edgeLeft]}
              onPress={ifTapped((e) => edgeTap(e, prev))}
            />
            <Pressable
              role="button"
              aria-label="Next"
              aria-disabled={!next}
              style={[styles.edge, styles.edgeRight]}
              onPress={ifTapped((e) => edgeTap(e, next))}
            />
          </>
        )}
        {/* A damaged file, or a format this browser lacks: still the
            operator's to save. Over the backdrop, so the button isn't also a
            tap to close. */}
        {uri && failed && (
          <View pointerEvents="box-none" style={styles.videoLayer}>
            <Text role="alert" style={styles.failedText}>
              {video ? "This video could not be played." : "This image could not be shown."}
            </Text>
            <Pressable
              role="button"
              style={styles.download}
              onPress={() => {
                downloadUrl(uri, downloadNameFor(servedPath(uri)))
                  .catch((err) => console.error("Download failed:", err));
              }}
            >
              <Text style={styles.downloadText}>Download</Text>
            </Pressable>
          </View>
        )}
        {uri && video && !failed && (
          <View pointerEvents="box-none" style={styles.videoLayer}>
            <VideoPlayer
              key={uri}
              uri={uri}
              label={inGallery ? `Video ${index + 1} of ${count}` : "Video"}
              videoStyle={{ maxWidth: "calc(100vw - 16px)", maxHeight: "82vh" }}
              fullscreen
              onError={() => setFailedUri(uri)}
              videoRef={mediaRef}
              bare={zoomed}
              startAt={start?.uri === uri ? start : null}
            />
          </View>
        )}
        <Pressable role="button" aria-label="Close" style={styles.close} onPress={onClose}>
          <Text style={styles.closeText}>✕</Text>
        </Pressable>
      </View>
    </Modal>
  );
}

/**
 * Zooming the open image, and keeping the browser from zooming the page.
 *
 * The listeners are native and not passive, because React's are passive and
 * `preventDefault` is the point: WebKit sends a pinch as `gesture*` events
 * whatever the viewport tag says, and Chromium sends a trackpad pinch as a
 * wheel with ctrl held. The transform is written straight to the element, so a pinch
 * re-renders nothing until it starts or ends.
 */
function useLightboxZoom({ uri, enabled, movedRef }: {
  uri: string | null;
  /** Whether what is open can zoom: not a file that failed to show. */
  enabled: boolean;
  /** Set once a gesture has travelled, so the click after it isn't a tap. */
  movedRef: MutableRefObject<boolean>;
}) {
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const mediaRef = useRef<HTMLImageElement | HTMLVideoElement | null>(null);
  const viewRef = useRef<ZoomView>(REST);
  const [zoomed, setZoomed] = useState(false);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const apply = useCallback((view: ZoomView) => {
    viewRef.current = view;
    if (mediaRef.current) {
      mediaRef.current.style.transform = isZoomed(view)
        ? `translate(${view.x}px, ${view.y}px) scale(${view.scale})`
        : "";
      // Not on a video, where a click still plays or pauses.
      if (mediaRef.current instanceof HTMLImageElement) mediaRef.current.style.cursor = isZoomed(view) ? "grab" : "";
    }
    setZoomed(isZoomed(view));
  }, []);

  /** The limits, and a client point measured from the box's center. */
  const measure = useCallback(() => {
    const media = mediaRef.current;
    if (!media || document.fullscreenElement) return null;
    let box: { left: number; top: number; width: number; height: number };
    let frame: ZoomFrame;
    if (media instanceof HTMLVideoElement) {
      // A video's element is its picture, sized by its player, which holds
      // still around it. It may grow over the whole screen, so its box is the
      // largest one there with the same center.
      const player = media.parentElement?.getBoundingClientRect();
      const screen = root?.getBoundingClientRect();
      if (!player || !screen || media.offsetWidth === 0) return null;
      const midX = player.left + media.offsetLeft + media.offsetWidth / 2;
      const midY = player.top + media.offsetTop + media.offsetHeight / 2;
      const width = 2 * Math.min(midX - screen.left, screen.right - midX);
      const height = 2 * Math.min(midY - screen.top, screen.bottom - midY);
      box = { left: midX - width / 2, top: midY - height / 2, width, height };
      frame = {
        box,
        fit: { width: media.offsetWidth, height: media.offsetHeight },
        // No larger than its native size.
        maxScale: nativeSizeScale(media.videoWidth, media.offsetWidth),
      };
    } else {
      const rect = boxRef.current?.getBoundingClientRect();
      if (!rect) return null;
      box = rect;
      frame = zoomFrame({ width: media.naturalWidth, height: media.naturalHeight }, box, isVector(media.src));
    }
    return {
      frame,
      at: (p: { clientX: number; clientY: number }): Point => ({
        x: p.clientX - (box.left + box.width / 2),
        y: p.clientY - (box.top + box.height / 2),
      }),
    };
  }, [root]);

  // The first of what may be two taps, and what it does if it was only one.
  const tapRef = useRef<{ x: number; y: number; time: number; timer?: ReturnType<typeof setTimeout> } | null>(null);
  const forgetTap = useCallback(() => {
    clearTimeout(tapRef.current?.timer);
    tapRef.current = null;
  }, []);

  // Every image opens at rest, and a tap on the last one does nothing here.
  useEffect(() => {
    apply(REST);
    return forgetTap;
  }, [uri, apply, forgetTap]);

  /** A tap that zooms if it is the second of two, and otherwise does
   *  `single`: once no second has come, or at once where two taps mean
   *  nothing, beside the picture or on one too small to zoom. */
  const pictureTap = useCallback((e: { clientX: number; clientY: number }, single: () => void) => {
    const m = measure();
    if (!m) return single();
    const first = tapRef.current;
    forgetTap();
    if (
      first && Date.now() - first.time < DOUBLE_TAP_MS
      && Math.hypot(e.clientX - first.x, e.clientY - first.y) < DOUBLE_TAP_SLOP
    ) {
      apply(doubleTap(viewRef.current, m.at(e), m.frame));
      return;
    }
    const zoomedNow = isZoomed(viewRef.current);
    if (!zoomedNow && (!canZoom(m.frame) || !onPicture(m.at(e), m.frame))) return single();
    tapRef.current = {
      x: e.clientX,
      y: e.clientY,
      time: Date.now(),
      // One tap on a zoomed image does nothing: it was likely a short pan.
      timer: zoomedNow ? undefined : setTimeout(() => { tapRef.current = null; single(); }, DOUBLE_TAP_MS),
    };
  }, [measure, forgetTap, apply]);

  useEffect(() => {
    if (!root) return;
    /** Two fingers: what they started from. */
    let pinch: { view: ZoomView; dist: number; mid: Point } | null = null;
    /** One finger or the mouse on a zoomed image: where it last was. */
    let drag: { x: number; y: number; fromX: number; fromY: number } | null = null;
    let gestureScale = 1;

    const middle = (t: TouchList) => ({
      clientX: (t[0].clientX + t[1].clientX) / 2,
      clientY: (t[0].clientY + t[1].clientY) / 2,
    });
    const distance = (t: TouchList) =>
      Math.max(1, Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY));
    const startDrag = (p: { clientX: number; clientY: number }) => {
      drag = isZoomed(viewRef.current)
        ? { x: p.clientX, y: p.clientY, fromX: p.clientX, fromY: p.clientY }
        : null;
    };
    const moveDrag = (p: { clientX: number; clientY: number }) => {
      const m = measure();
      if (!drag || !m) return;
      if (Math.hypot(p.clientX - drag.fromX, p.clientY - drag.fromY) > TAP_SLOP) movedRef.current = true;
      apply(panBy(viewRef.current, p.clientX - drag.x, p.clientY - drag.y, m.frame));
      drag.x = p.clientX;
      drag.y = p.clientY;
    };

    const onTouchStart = (e: TouchEvent) => {
      if (!enabledRef.current) return;
      if (e.touches.length === 2) {
        const m = measure();
        if (!m) return;
        e.preventDefault();
        forgetTap();
        movedRef.current = true;
        drag = null;
        pinch = { view: viewRef.current, dist: distance(e.touches), mid: m.at(middle(e.touches)) };
      } else if (e.touches.length === 1) {
        startDrag(e.touches[0]);
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length > 1) e.preventDefault();
      if (pinch && e.touches.length >= 2) {
        const m = measure();
        if (!m) return;
        apply(zoomTo(
          pinch.view,
          pinch.view.scale * (distance(e.touches) / pinch.dist),
          pinch.mid,
          m.at(middle(e.touches)),
          m.frame,
        ));
      } else if (drag && e.touches.length === 1) {
        e.preventDefault();
        moveDrag(e.touches[0]);
      }
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) pinch = null;
      // The finger a pinch leaves behind carries on as a pan.
      if (e.touches.length === 1 && enabledRef.current) startDrag(e.touches[0]);
      if (e.touches.length === 0) drag = null;
    };

    const onWheel = (e: WheelEvent) => {
      const zooming = e.ctrlKey || e.metaKey;
      if (zooming) {
        e.preventDefault();
        // A click just before was not a request to close what is being zoomed.
        forgetTap();
      }
      const m = enabledRef.current ? measure() : null;
      if (!m) return;
      // Lines or pages to pixels, for the mice that report those.
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      if (zooming) {
        // A mouse's notch is ~100px where a trackpad's step is a few, so cap
        // it: one notch is one modest step.
        const dy = Math.max(-30, Math.min(30, e.deltaY * unit));
        const at = m.at(e);
        apply(zoomTo(viewRef.current, viewRef.current.scale * Math.exp(-dy * 0.01), at, at, m.frame));
      } else if (isZoomed(viewRef.current)) {
        e.preventDefault();
        apply(panBy(viewRef.current, -e.deltaX * unit, -e.deltaY * unit, m.frame));
      }
    };

    // WebKit's pinch. On a phone the touches above are the same gesture, so
    // there it is only refused; from a Mac's trackpad there are no touches.
    const onGesture = (e: Event) => {
      e.preventDefault();
      forgetTap();
      const g = e as Event & { scale: number; clientX: number; clientY: number };
      if (g.type === "gesturestart") gestureScale = viewRef.current.scale;
      if (g.type !== "gesturechange" || pinch || drag || !enabledRef.current || navigator.maxTouchPoints > 0) return;
      const m = measure();
      if (!m) return;
      const at = m.at(g);
      apply(zoomTo(viewRef.current, gestureScale * g.scale, at, at, m.frame));
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      movedRef.current = false;
      if (enabledRef.current) startDrag(e);
    };
    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || !drag) return;
      // Let go outside the window, where nothing told us.
      if (e.buttons === 0) drag = null;
      else moveDrag(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerType === "mouse") drag = null;
    };
    // A mouse that dragged a zoomed video still ends in a click on it, which
    // would play or pause. (An image's click is the backdrop's to judge.)
    const onClick = (e: MouseEvent) => {
      if (!movedRef.current || !(e.target instanceof HTMLVideoElement)) return;
      movedRef.current = false;
      e.stopPropagation();
      e.preventDefault();
    };
    // A turned phone or a resized window: the old pan may be out of bounds.
    const onResize = () => {
      const m = measure();
      if (m) apply(panBy(viewRef.current, 0, 0, m.frame));
    };

    const active = { passive: false } as const;
    root.addEventListener("touchstart", onTouchStart, active);
    root.addEventListener("touchmove", onTouchMove, active);
    root.addEventListener("touchend", onTouchEnd);
    root.addEventListener("touchcancel", onTouchEnd);
    root.addEventListener("wheel", onWheel, active);
    root.addEventListener("pointerdown", onPointerDown);
    root.addEventListener("click", onClick, true);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("resize", onResize);
    for (const type of ["gesturestart", "gesturechange", "gestureend"]) root.addEventListener(type, onGesture, active);
    return () => {
      root.removeEventListener("touchstart", onTouchStart);
      root.removeEventListener("touchmove", onTouchMove);
      root.removeEventListener("touchend", onTouchEnd);
      root.removeEventListener("touchcancel", onTouchEnd);
      root.removeEventListener("wheel", onWheel);
      root.removeEventListener("pointerdown", onPointerDown);
      root.removeEventListener("click", onClick, true);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("resize", onResize);
      for (const type of ["gesturestart", "gesturechange", "gestureend"]) root.removeEventListener(type, onGesture);
    };
  }, [root, measure, apply, forgetTap, movedRef]);

  return { boxRef, mediaRef, setRoot, zoomed, pictureTap };
}

/** Sharp at any size, so it is never too small to fill the screen. */
const isVector = (url: string) => /\.svg$/i.test(servedPath(url));

const IMAGE_BOX: CSSProperties = { width: "100%", height: "92%" };
const IMAGE: CSSProperties = {
  display: "block",
  width: "100%",
  height: "100%",
  // Shrunk to fit, never enlarged. `zoomFrame` assumes the same.
  objectFit: "scale-down",
  transformOrigin: "center",
  userSelect: "none",
};
const VECTOR_IMAGE: CSSProperties = { ...IMAGE, objectFit: "contain" };

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.95)",
    overflow: "hidden",
    // The browser's own pinch and double-tap zoom would scale the page.
    touchAction: "none",
  } as any,
  backdrop: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 8,
  },
  image: {
    width: "100%",
    height: "92%",
  },
  failedText: {
    color: "#aaa",
    fontSize: 15,
  },
  download: {
    marginTop: 12,
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  downloadText: {
    color: "#6cb6ff",
    fontSize: 15,
  },
  // Where a video sits: over the backdrop, centered above the caption, and
  // letting taps beside it through to the backdrop (`box-none`).
  videoLayer: {
    position: "absolute",
    top: 8,
    left: 8,
    right: 8,
    bottom: 48,
    justifyContent: "center",
    alignItems: "center",
  },
  caption: {
    color: "#888",
    fontSize: 14,
    marginTop: 20,
  },
  captionHidden: {
    opacity: 0,
  },
  // The tap targets for stepping: the outer fifth of the screen each side,
  // full height. Drawn as nothing.
  edge: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: "20%",
  },
  edgeLeft: {
    left: 0,
  },
  edgeRight: {
    right: 0,
  },
  close: {
    position: "absolute",
    top: 12,
    right: 12,
    width: 40,
    height: 40,
    borderRadius: 20,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: "rgba(40, 40, 40, 0.6)",
  },
  closeText: {
    color: "#ddd",
    fontSize: 18,
  },
});
