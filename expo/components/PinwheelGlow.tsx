import { useState } from "react";
import { Platform, StyleSheet, View, type LayoutChangeEvent } from "react-native";
import { PINWHEEL_MASK, pinwheelGradient } from "@shared/narrative-status";

/**
 * The glow of several awaiting narratives on one row — a daemon's in the
 * brane switcher — as a pinwheel of their hues round the rim, each an equal
 * length of it (`pinwheelGradient`, `src/shared/narrative-status.ts`).
 *
 * A `box-shadow` cannot carry a gradient, so this is a layer of its own:
 * absolutely filling the row, under the row's content and over its
 * background, where the inset ring sits, and transparent to touches. Its
 * slices are cut by the row's measured size, so it draws nothing until the
 * first layout. Fewer than two hues draw nothing here: one is the row's
 * `box-shadow` ring, the same as the narrative's own card wears.
 *
 * Web only, like the ring: native has no `conic-gradient` or `mask-image`.
 */
export default function PinwheelGlow({ hues, radius }: { hues: number[]; radius: number }) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  if (Platform.OS !== "web" || hues.length < 2) return null;
  const onLayout = (e: LayoutChangeEvent) => {
    const { width: w, height: h } = e.nativeEvent.layout;
    if (!size || size.w !== w || size.h !== h) setSize({ w, h });
  };
  const gradient = size ? pinwheelGradient(hues, size.w, size.h) : undefined;
  return (
    <View
      pointerEvents="none"
      aria-hidden
      onLayout={onLayout}
      style={[
        StyleSheet.absoluteFill,
        {
          borderRadius: radius,
          backgroundImage: gradient,
          maskImage: PINWHEEL_MASK,
          WebkitMaskImage: PINWHEEL_MASK,
          opacity: gradient ? 1 : 0,
          transitionProperty: "opacity",
          transitionDuration: "400ms",
        } as any,
      ]}
    />
  );
}
