import { useEffect } from "react";
import { Pressable, Text } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useScreenReader } from "../input/useScreenReader";
import { tokens } from "../theme/tokens";
import { useLiveRegion } from "./announce";
import { useSplitView } from "./split-view";

const AUTO_HIDE_MS = 3_000;
/** One that can be tapped takes reading, deciding and reaching for. */
const OPENS_HIDE_MS = 6_000;
/** With a screen reader a message waits for whatever is being said, then is read out. */
const SPOKEN_HIDE_MS = 10_000;
/** With a screen reader it is first heard, after whatever is being said, and then found. */
const OPENS_SPOKEN_HIDE_MS = 25_000;
/** Clears a screen's header row, so the toast sits just under it. */
const HEADER = 64;
const MARGIN = 20;
/** A line of text needs no more, and a tappable one must not cover half a tablet. */
const MAX_WIDTH = 480;

interface ToastProps {
  text: string;
  /** The session it is about: the same words about another one are a new message. */
  about?: string | undefined;
  onDone: () => void;
  /** What a tap does; without it touches pass through to the screen under it. */
  onOpen?: (() => void) | undefined;
}

/** Auto-hides after 3 s, or 6 s when a tap opens something (10 s and 25 s with a screen reader); the caller clears `conn.toast` from `onDone` (spec 12). */
export function Toast(props: ToastProps) {
  // A replacement message gets its own full reading time.
  return <ToastMessage key={`${props.about ?? ""} ${props.text}`} {...props} />;
}

function ToastMessage({ text, onDone, onOpen }: ToastProps) {
  const insets = useSafeAreaInsets();
  const { split, detail } = useSplitView();
  // Beside a session list it keeps to the session, off the list's tabs and rows.
  const width = Math.min(MAX_WIDTH, detail.width - insets.right - 2 * MARGIN);
  useLiveRegion(text);
  const opens = onOpen !== undefined;
  const spoken = useScreenReader();
  useEffect(() => {
    const timer = setTimeout(
      onDone,
      opens
        ? spoken
          ? OPENS_SPOKEN_HIDE_MS
          : OPENS_HIDE_MS
        : spoken
          ? SPOKEN_HIDE_MS
          : AUTO_HIDE_MS,
    );
    return () => clearTimeout(timer);
  }, [onDone, opens, spoken]);

  return (
    <Pressable
      accessible={opens}
      accessibilityRole={opens ? "button" : undefined}
      accessibilityHint={opens ? "Opens this session" : undefined}
      disabled={!opens}
      pointerEvents={opens ? "auto" : "none"}
      onPress={onOpen}
      style={{
        position: "absolute",
        ...(split ? { right: insets.right + MARGIN, width } : { left: MARGIN, right: MARGIN }),
        // At the top: at the bottom it covered Chat's composer and what the owner was typing.
        top: insets.top + HEADER,
        backgroundColor: tokens.surface2,
        borderColor: tokens.border,
        borderWidth: 1,
        borderRadius: tokens.radius.md,
        paddingHorizontal: 14,
        paddingVertical: 10,
        ...(opens && { minHeight: 48, justifyContent: "center" }),
      }}
    >
      <Text
        accessibilityLiveRegion="polite"
        style={{ color: tokens.text, fontSize: 13, textAlign: "center" }}
      >
        {text}
      </Text>
    </Pressable>
  );
}
