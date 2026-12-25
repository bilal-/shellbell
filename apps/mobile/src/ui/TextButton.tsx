import { Pressable, Text } from "react-native";
import { tokens } from "../theme/tokens";

/** A word to press, in a header or a bar. */
export function TextButton({
  text,
  label,
  onPress,
  role = "button",
  on,
}: {
  text: string;
  label: string;
  onPress: () => void;
  role?: "button" | "switch";
  on?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityLabel={label}
      accessibilityState={on === undefined ? undefined : { checked: on }}
      onPress={onPress}
      hitSlop={8}
      style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 8 }}
    >
      <Text style={{ color: on === false ? tokens.textMuted : tokens.text, fontSize: 15 }}>
        {text}
      </Text>
    </Pressable>
  );
}
