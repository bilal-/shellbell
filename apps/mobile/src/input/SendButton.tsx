import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, type PressableProps } from "react-native";
import { tokens } from "../theme/tokens";
import { AppIcon } from "../ui/AppIcon";

/** A send usually finishes well inside this, and then nothing flickers. */
export const SENDING_SHOWN_MS = 300;

/** The composer's Send: bright when it can send, and turning while a slow send is under way. */
export function SendButton({
  label,
  accent,
  ready,
  sending,
  ...pressable
}: {
  label: string;
  accent: string;
  /** Pressing it would send now. */
  ready: boolean;
  sending: boolean;
} & Pick<
  PressableProps,
  "onPress" | "onLongPress" | "accessibilityHint" | "accessibilityActions" | "onAccessibilityAction"
>) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!sending) return;
    const timer = setTimeout(() => setSlow(true), SENDING_SHOWN_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [sending]);
  const turning = sending && slow;
  const bright = ready || (sending && !slow);
  return (
    <Pressable
      {...pressable}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !ready, busy: sending }}
      disabled={!ready}
      style={{
        width: 44,
        height: 44,
        borderRadius: tokens.radius.md,
        backgroundColor: bright ? accent : tokens.surface2,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {turning ? (
        <ActivityIndicator size="small" color={accent} />
      ) : (
        <AppIcon name="return" color={bright ? tokens.bg : tokens.textFaint} />
      )}
    </Pressable>
  );
}
