import { Pressable, Text, View } from "react-native";
import { agentName } from "../input/agentPrompt";
import { tokens } from "../theme/tokens";
import { useLiveRegion } from "../ui/announce";

/** Chat before the computer's first page: never the terminal, never a timer. */
export function ChatOpening({ agent }: { agent: string | undefined }) {
  const name = agentName(agent);
  return (
    <View testID="chat-opening" style={{ flex: 1, backgroundColor: tokens.bg, padding: 16 }}>
      <Text accessibilityLiveRegion="polite" style={{ color: tokens.textMuted, fontSize: 14 }}>
        {name ? `Opening ${name}’s chat…` : "Opening the chat…"}
      </Text>
    </View>
  );
}

/** A new agent's empty chat, inviting its first message. */
export function ChatStart({
  agent,
  quiet = false,
}: {
  agent: string | undefined;
  quiet?: boolean;
}) {
  const name = agentName(agent);
  return (
    <View testID="chat-start" style={{ flex: 1, backgroundColor: tokens.bg, padding: 16 }}>
      {/* Quiet once the first message is on its way: the receipt below says what happens. */}
      {quiet ? null : (
        <Text style={{ color: tokens.textMuted, fontSize: 14 }}>
          {name ? `Start a conversation with ${name}` : "Start a conversation"}
        </Text>
      )}
    </View>
  );
}

/** A strip over Chat saying it can't update now, with the way to the terminal. */
export function ChatUnavailableBanner({
  text = "Chat isn’t available right now.",
  onShowTerminal,
}: {
  text?: string;
  onShowTerminal: () => void;
}) {
  useLiveRegion(text);
  return (
    <View
      testID="chat-unavailable"
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        columnGap: 12,
        paddingLeft: 12,
        backgroundColor: tokens.surface2,
      }}
    >
      <Text
        accessibilityRole="text"
        accessibilityLiveRegion="polite"
        // The only place that says why, so it is never cut short: it wraps, and once the button
        // leaves it less than half the strip the button goes below.
        style={{
          flexGrow: 1,
          flexShrink: 1,
          flexBasis: "50%",
          paddingVertical: 6,
          color: tokens.text,
          fontSize: 14,
        }}
      >
        {text}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Show terminal"
        onPress={onShowTerminal}
        style={({ pressed }) => ({
          minHeight: 44,
          marginLeft: "auto",
          paddingHorizontal: 12,
          justifyContent: "center",
          opacity: pressed ? 0.6 : 1,
        })}
      >
        <Text style={{ color: tokens.text, fontSize: 14, fontWeight: "600" }}>Show terminal</Text>
      </Pressable>
    </View>
  );
}

/** A short line at the top of Chat when the session's chat was replaced. */
export function ChatNotice({ text }: { text: string }) {
  useLiveRegion(text);
  return (
    <Text
      testID="chat-notice"
      accessibilityLiveRegion="polite"
      style={{
        color: tokens.textMuted,
        fontSize: 13,
        textAlign: "center",
        paddingVertical: 6,
        borderBottomWidth: 1,
        borderBottomColor: tokens.border,
      }}
    >
      {text}
    </Text>
  );
}

/** Over earlier rows kept, dimmed and read-only, while the computer opens the chat again. */
export function ChatChecking() {
  return (
    <Text
      testID="chat-checking"
      accessibilityLiveRegion="polite"
      style={{ color: tokens.textMuted, fontSize: 13, paddingHorizontal: 14, paddingVertical: 6 }}
    >
      Checking…
    </Text>
  );
}
