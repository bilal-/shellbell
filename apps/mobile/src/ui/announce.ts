import { useEffect, useRef } from "react";
import { AccessibilityInfo, Platform } from "react-native";

/** Enough to know what it is about; the whole text is on screen to read. */
const SPOKEN_CHARS = 300;

/** Has VoiceOver or TalkBack say `text`, after whatever it is saying now. Silent with neither on. */
export function announce(text: string): void {
  const said = text.replace(/\s+/g, " ").trim();
  if (!said) return;
  AccessibilityInfo?.announceForAccessibilityWithOptions(
    said.length > SPOKEN_CHARS ? `${said.slice(0, SPOKEN_CHARS)}…` : said,
    { queue: true },
  );
}

/**
 * Says `text` on iOS when it appears or changes. For views with `accessibilityLiveRegion`, which
 * only Android reads: there the system announces them itself.
 */
export function useLiveRegion(text: string | null): void {
  useSpoken(text && Platform.OS === "ios" ? text : null);
}

/** Says `text` when it appears or changes, on either system: for what no live region covers. */
export function useSpoken(text: string | null): void {
  useEffect(() => {
    if (text) announce(text);
  }, [text]);
}

/**
 * Says `text` when it changes after the first draw: for words that change under a reader who is
 * already on the screen. What is there on arrival is theirs to read.
 */
export function useSpokenChange(text: string | null, quiet = false): void {
  const arrived = useRef(false);
  const last = useRef(text);
  useEffect(() => {
    // While `quiet`, as behind another screen, changes are taken in unsaid: coming back to them
    // is arriving again.
    if (arrived.current && !quiet && text && text !== last.current) announce(text);
    arrived.current = true;
    last.current = text;
  }, [text, quiet]);
}

/** A place in a screen that says what changed there. It draws nothing. */
export function SpokenChange({ text, quiet }: { text: string | null; quiet?: boolean }): null {
  useSpokenChange(text, quiet);
  return null;
}
