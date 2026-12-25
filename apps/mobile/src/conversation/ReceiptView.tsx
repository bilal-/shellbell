import { Pressable, Text } from "react-native";
import { tokens } from "../theme/tokens";
import { useLiveRegion } from "../ui/announce";
import { CheckIn, Fade } from "./motion";
import type { SendReceipt } from "./receipt";

const COLOR: Record<SendReceipt["state"], string> = {
  sending: tokens.textMuted,
  sent: tokens.textMuted,
  refused: tokens.terminal16[3],
  unknown: tokens.terminal16[3],
};

/** The latest send's outcome under the conversation. A tap dismisses it. */
export function ReceiptView({
  receipt,
  onDismiss,
}: {
  receipt: SendReceipt;
  onDismiss: () => void;
}) {
  const spoken = receipt.state === "sent" ? `${receipt.text}, confirmed` : receipt.text;
  useLiveRegion(receipt.state === "sending" ? null : spoken);
  return (
    // At the right of the chat's column, not of a tablet's whole width.
    <Fade
      style={{
        alignSelf: "center",
        alignItems: "flex-end",
        width: "100%",
        maxWidth: tokens.messageWidth,
      }}
    >
      <Pressable
        testID="send-receipt"
        accessibilityRole="button"
        accessibilityLabel={spoken}
        accessibilityHint="Dismisses this message"
        accessibilityLiveRegion="polite"
        onPress={onDismiss}
        hitSlop={{ top: 6, bottom: 6 }}
        style={{
          minHeight: 32,
          maxWidth: "100%",
          paddingHorizontal: 12,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: 4,
        }}
      >
        <Text
          style={{ flexShrink: 1, color: COLOR[receipt.state], fontSize: 12, textAlign: "right" }}
        >
          {receipt.text}
        </Text>
        {receipt.state === "sent" ? (
          <CheckIn>
            <Text style={{ color: tokens.terminal16[2], fontSize: 12, fontWeight: "700" }}>✓</Text>
          </CheckIn>
        ) : null}
      </Pressable>
    </Fade>
  );
}
