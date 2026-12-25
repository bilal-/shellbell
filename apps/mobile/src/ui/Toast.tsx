import { useEffect } from "react";
import { Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { tokens } from "../theme/tokens";
import { useLiveRegion } from "./announce";

const AUTO_HIDE_MS = 3_000;
/** Clears a screen's header row, so the toast sits just under it. */
const HEADER = 64;

interface ToastProps {
  text: string;
  onDone: () => void;
}

/** Auto-hides after 3 s; the caller clears `conn.toast` from `onDone` (spec 12). */
export function Toast({ text, onDone }: ToastProps) {
  // A replacement message gets its own full reading time.
  return <ToastMessage key={text} text={text} onDone={onDone} />;
}

function ToastMessage({ text, onDone }: ToastProps) {
  const insets = useSafeAreaInsets();
  useLiveRegion(text);
  useEffect(() => {
    const timer = setTimeout(onDone, AUTO_HIDE_MS);
    return () => clearTimeout(timer);
  }, [onDone]);

  return (
    <View
      style={{
        position: "absolute",
        left: 20,
        right: 20,
        // At the top: at the bottom it covered Chat's composer and what the owner was typing.
        top: insets.top + HEADER,
        backgroundColor: tokens.surface2,
        borderColor: tokens.border,
        borderWidth: 1,
        borderRadius: tokens.radius.md,
        paddingHorizontal: 14,
        paddingVertical: 10,
      }}
    >
      <Text
        accessibilityLiveRegion="polite"
        style={{ color: tokens.text, fontSize: 13, textAlign: "center" }}
      >
        {text}
      </Text>
    </View>
  );
}
