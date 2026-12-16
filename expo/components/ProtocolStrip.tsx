import React from "react";
import type { ProtocolNamespace } from "@shared/protocol-names";
import type { ProtocolSuggestion } from "@shared/protocol-suggest";
import { useHorizontalPanGuard } from "@/lib/panGuard";

/** The mark a non-built-in chip carries, so precedence is visible at the
 *  moment of choosing: the fold's own protocols and the operator's read
 *  differently from brane's. */
const NAMESPACE_MARK: Record<ProtocolNamespace, string | null> = {
  fold: "#7fd18b",
  home: "#8ab4ff",
  brane: null,
};

/** A description as a native tooltip shows it: plain text, so the code
 *  spans and bold a protocol's opening sentence carries (`` `/rrr` ``,
 *  `**twin**`) lose their marks rather than show them. Only those two marks:
 *  an underscore is as likely part of a name (`LIVE_loop`) as emphasis. */
function tooltipText(description: string): string {
  return description.replace(/\*\*|`/g, "");
}

/** The composer's `/` typeahead: the line above the input opened into a row
 *  of protocols that what is being typed could complete to, best first
 *  (`suggestProtocols`). Web only. A chip never takes focus — `mousedown` is
 *  swallowed, as FilesView's × does — so choosing one keeps the textarea
 *  focused and a phone's keyboard up. The row scrolls sideways, so it holds
 *  a horizontal pan to itself (`useHorizontalPanGuard`), as code blocks do:
 *  otherwise scrolling it would also swipe the pane over to the terminal. */
export const ProtocolStrip = React.forwardRef<HTMLDivElement, {
  suggestions: ProtocolSuggestion[];
  onPick: (command: string) => void;
  /** Focus left a chip for somewhere outside the strip: `next` is where it
   *  went (null for nowhere). Chips are reachable by keyboard (Shift-Tab from
   *  the textarea), so the composer closes the strip here, not only on the
   *  textarea's blur. */
  onFocusLeave?: (next: Element | null) => void;
}>(function ProtocolStrip({ suggestions, onPick, onFocusLeave }, ref) {
  const panGuard = useHorizontalPanGuard();
  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Protocols"
      data-composer="1"
      onMouseDown={(e) => e.preventDefault()}
      onBlur={(e) => {
        const next = e.relatedTarget as Element | null;
        if (!e.currentTarget.contains(next)) onFocusLeave?.(next);
      }}
      {...panGuard}
      style={{
        display: "flex",
        flexDirection: "row",
        gap: 6,
        overflowX: "auto",
        overflowY: "hidden",
        padding: "6px 8px 0",
        borderTop: "1px solid rgb(216, 216, 216)",
        backgroundColor: "#1a1a1a",
        flexShrink: 0,
        scrollbarWidth: "none",
        WebkitOverflowScrolling: "touch",
      } as React.CSSProperties}
    >
      {suggestions.map((s) => {
        const mark = NAMESPACE_MARK[s.from];
        return (
          <button
            key={s.command}
            type="button"
            aria-label={`/${s.command}${s.from === "brane" ? "" : `, ${s.from} protocol`}${s.shadowed ? ", shadowed" : ""}`}
            title={s.description ? tooltipText(s.description) : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(s.command)}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 5,
              flexShrink: 0,
              height: 28,
              padding: "0 10px",
              borderRadius: 14,
              border: `1px solid ${mark ?? "#555"}`,
              backgroundColor: "#111",
              color: "#e0e0e0",
              opacity: s.shadowed ? 0.5 : 1,
              fontSize: 14,
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              whiteSpace: "nowrap",
              cursor: "pointer",
            }}
          >
            {mark && (
              <span aria-hidden style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: mark, flexShrink: 0 }} />
            )}
            /{s.command}
          </button>
        );
      })}
    </div>
  );
});
