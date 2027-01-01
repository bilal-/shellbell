import { Pressable, Text, View } from "react-native";
import { tokens } from "../theme/tokens";

/** Why a file can't be shown, in the middle of where it would be, with a way on when there is one. */
export function FileProblem({
  text,
  action,
  onAction,
}: {
  text: string;
  /** What the button says; none without `onAction`. */
  action?: string;
  onAction?: () => void;
}) {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
      <Text
        accessibilityRole="alert"
        style={{ color: tokens.text, fontSize: 16, lineHeight: 23, textAlign: "center" }}
      >
        {text}
      </Text>
      {action && onAction ? (
        <Pressable
          accessibilityRole="button"
          onPress={onAction}
          style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 16 }}
        >
          <Text style={{ color: tokens.accents.emerald, fontSize: 16 }}>{action}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
