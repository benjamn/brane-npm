import { useEffect, useRef } from "react";
import { View, Text, Image, Pressable, Modal, StyleSheet, Platform } from "react-native";
import { galleryPosition, swipeStep, keyStep, TAP_SLOP } from "@shared/lightbox-gallery";
import { isVideoPayloadUrl as isVideoUrl } from "@shared/payload-inline";
import VideoPlayer, { type VideoStart } from "./VideoPlayer";

/**
 * A full-screen image or video, and a way to step to the ones either side.
 *
 * `gallery` is the ordered list the open item belongs to (for the chat,
 * every image and video in the narrative, oldest first: see
 * `src/shared/lightbox-gallery.ts`). When `uri` is in it, a horizontal swipe,
 * a tap on the left or right edge, and the ← / → keys move to its neighbors
 * without closing, and a counter says where you are. There are no arrow
 * buttons: they covered the picture. An image that isn't in the gallery (one
 * opened from the Files view) shows alone, as the lightbox always did.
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

  // A touch that travelled is a swipe (or an abandoned one), never a tap: it
  // must not also close the lightbox or step from an edge. Judged during the
  // move, so it's settled before any press fires on release.
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const movedRef = useRef(false);
  const touchHandlers = {
    onTouchStart: (e: any) => {
      movedRef.current = false;
      const touch = e.nativeEvent;
      touchStartRef.current = { x: touch.pageX, y: touch.pageY };
    },
    onTouchMove: (e: any) => {
      const start = touchStartRef.current;
      if (!start) return;
      const touch = e.nativeEvent;
      if (Math.abs(touch.pageX - start.x) > TAP_SLOP || Math.abs(touch.pageY - start.y) > TAP_SLOP) {
        movedRef.current = true;
      }
    },
    onTouchEnd: (e: any) => {
      const start = touchStartRef.current;
      touchStartRef.current = null;
      if (!start) return;
      const touch = e.nativeEvent;
      const step = swipeStep(touch.pageX - start.x, touch.pageY - start.y);
      const target = step < 0 ? prev : step > 0 ? next : null;
      if (target) onNavigate(target);
    },
    onTouchCancel: () => { touchStartRef.current = null; },
  };
  const ifTapped = (fn: () => void) => () => {
    if (movedRef.current) movedRef.current = false;
    else fn();
  };

  const inGallery = index >= 0 && count > 1;
  const video = uri !== null && isVideoUrl(uri);

  return (
    <Modal visible={uri !== null} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.root} {...touchHandlers}>
        <Pressable style={styles.backdrop} tabIndex={-1} onPress={ifTapped(onClose)}>
          {uri && !video && (
            <Image
              source={{ uri }}
              aria-label={inGallery ? `Image ${index + 1} of ${count}` : "Image"}
              style={styles.image}
              resizeMode="contain"
            />
          )}
          {video && <View style={styles.image} />}
          <Text style={styles.caption} aria-live="polite">
            {`${inGallery ? `${index + 1} / ${count} · ` : ""}${video ? "Tap outside to close" : inGallery ? "Tap to close" : "Tap anywhere to close"}`}
          </Text>
        </Pressable>
        {/* Tap an edge to step. Invisible, so nothing covers the picture;
            under the video layer, so a tap on a video plays it and its bar
            still seeks. At either end of the gallery the edge does nothing
            rather than close. */}
        {inGallery && (
          <>
            <Pressable
              role="button"
              aria-label="Previous"
              aria-disabled={!prev}
              style={[styles.edge, styles.edgeLeft]}
              onPress={ifTapped(() => { if (prev) onNavigate(prev); })}
            />
            <Pressable
              role="button"
              aria-label="Next"
              aria-disabled={!next}
              style={[styles.edge, styles.edgeRight]}
              onPress={ifTapped(() => { if (next) onNavigate(next); })}
            />
          </>
        )}
        {uri && video && (
          <View pointerEvents="box-none" style={styles.videoLayer}>
            <VideoPlayer
              key={uri}
              uri={uri}
              label={inGallery ? `Video ${index + 1} of ${count}` : "Video"}
              videoStyle={{ maxWidth: "calc(100vw - 16px)", maxHeight: "82vh" }}
              fullscreen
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

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.95)",
  },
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
