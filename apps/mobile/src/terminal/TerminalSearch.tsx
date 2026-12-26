import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { tokens } from "../theme/tokens";
import { AppIcon } from "../ui/AppIcon";
import { LiveText } from "../ui/LiveText";
import type { TerminalCommand } from "./controls";

/** Search over the loaded terminal history. It stays mounted, so reopening keeps the last search. */
export function TerminalSearch({
  open,
  status,
  command,
  onClose,
}: {
  open: boolean;
  /** What the terminal page said about the last search. */
  status: string;
  command: (value: TerminalCommand) => boolean;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState({ caseSensitive: false, wholeWord: false, regex: false });
  if (!open) return null;
  return (
    <View style={{ backgroundColor: tokens.surface, padding: 8, gap: 6 }}>
      <TextInput
        accessibilityLabel="Find in loaded terminal history"
        autoFocus
        value={query}
        maxLength={256}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="Find in loaded history"
        placeholderTextColor={tokens.textMuted}
        style={{ color: tokens.text, padding: 10, backgroundColor: tokens.bg, borderRadius: 8 }}
        onChangeText={(text) => {
          setQuery(text);
          command({ type: "search", text, direction: "next", ...options });
        }}
      />
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center" }}>
        {(["caseSensitive", "wholeWord"] as const).map((name) => (
          <Pressable
            key={name}
            accessibilityRole="button"
            accessibilityLabel={name === "caseSensitive" ? "Match case" : "Whole word"}
            accessibilityState={{ selected: options[name] }}
            onPress={() => {
              const next = { ...options, [name]: !options[name] };
              setOptions(next);
              command({ type: "search", text: query, direction: "next", ...next });
            }}
            style={{ padding: 12, minHeight: 48, justifyContent: "center" }}
          >
            <Text
              style={
                options[name]
                  ? { color: tokens.accents.emerald, textDecorationLine: "underline" }
                  : { color: tokens.textMuted }
              }
            >
              {name === "caseSensitive" ? "Aa" : "Word"}
            </Text>
          </Pressable>
        ))}
        {(["previous", "next"] as const).map((direction) => (
          <Pressable
            key={direction}
            accessibilityRole="button"
            accessibilityLabel={
              direction === "next" ? "Next search match" : "Previous search match"
            }
            onPress={() => command({ type: "search", text: query, direction, ...options })}
            style={{ padding: 12, minHeight: 48, justifyContent: "center" }}
          >
            <AppIcon name={direction === "next" ? "down" : "up"} />
          </Pressable>
        ))}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close terminal search"
          onPress={() => {
            onClose();
            command({ type: "clear-search" });
          }}
          style={{ padding: 12, minHeight: 48, justifyContent: "center" }}
        >
          <Text style={{ color: tokens.text }}>Done</Text>
        </Pressable>
      </View>
      <LiveText style={{ color: tokens.textMuted, fontSize: 12 }}>{status}</LiveText>
    </View>
  );
}
