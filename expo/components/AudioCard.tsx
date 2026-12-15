/** An audio card: a dial that puts the track on the jukebox, its title, and
 *  the clock while it is the track in this narrative's slot, with ✕ Stop
 *  beside it then. The Files view shows one for an audio file in a fold, the
 *  chat one for an audio payload in a message.
 *
 *  The dial is the control; the element lives in `@/lib/jukebox`, outside
 *  every screen, which is what lets the track keep playing wherever you go,
 *  and what puts it on the header's, the switcher's and the list card's dials,
 *  whose long-press comes back to where the track came from (`trackHref`).
 *  Web only: elsewhere it renders nothing, and the caller shows the file. */
import { Platform, StyleSheet, Text } from "react-native";
import { formatClock } from "@shared/audio-dial";
import { sameTrack, trackTitle, type JukeboxTrack } from "@shared/now-playing";
import { ejectTrack, useJukeboxEntry } from "@/lib/jukebox";
import NowPlayingDial, { UI_FONT } from "./NowPlayingDial";

export default function AudioCard({
  track,
  style,
}: {
  track: JukeboxTrack;
  /** Merged over the card's own row style, e.g. to drop its padding inside a
   *  chat bubble. */
  style?: React.CSSProperties;
}) {
  const entry = useJukeboxEntry(track.nid);
  if (Platform.OS !== "web") return null;
  const live = entry && sameTrack(entry.track, track) ? entry : null;
  const held = entry && !live ? trackTitle(entry.track.path) : null;
  // One line, whatever it says: in the chat every audio card in the
  // narrative changes its line the moment any of them starts, and a line that
  // wrapped differently would move the message under the reader's finger.
  const line = live
    ? (live.status === "error" ? "Couldn't play this file." : `${formatClock(live.position)} / ${formatClock(live.duration)}`)
    : held
      ? `Tap ▶ to play in place of ${held}`
      : "Tap ▶ to play; it plays on as you go.";
  return (
    <div style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 14, padding: 12, ...style }}>
      <NowPlayingDial nid={track.nid} track={track} size={56} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.title} numberOfLines={2}>{trackTitle(track.path)}</Text>
        <Text style={styles.line} numberOfLines={1}>{line}</Text>
      </div>
      {live && (
        // Stop lives here, not on the small dials: they show only the dial.
        <button
          onClick={() => ejectTrack(track.nid)}
          title="Stop and take it off the jukebox"
          style={{ background: "none", border: "none", color: "#8a9590", fontFamily: UI_FONT, fontSize: 14, padding: "6px 8px", cursor: "pointer", whiteSpace: "nowrap" }}
        >
          ✕ Stop
        </button>
      )}
    </div>
  );
}

const styles = StyleSheet.create({
  title: { color: "#ddd", fontSize: 15, lineHeight: 20 },
  line: { color: "#8a9590", fontSize: 13, marginTop: 4, fontVariant: ["tabular-nums"] },
});
