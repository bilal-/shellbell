import { Pressable, Text, View } from "react-native";
import { tokens } from "../theme/tokens";

/**
 * Two or three ways to see the same thing, all in view with the current one marked: small
 * enough for a header. 32 points tall to look at, 44 to hit.
 */
export function Choice<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  /** What is being chosen, for a screen reader: "View". */
  label: string;
  options: readonly { readonly value: T; readonly text: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      style={{
        flexDirection: "row",
        padding: 2,
        borderRadius: 9,
        backgroundColor: tokens.surface,
        borderWidth: 1,
        borderColor: tokens.border,
      }}
    >
      {options.map((option) => {
        const on = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="radio"
            accessibilityLabel={option.text}
            accessibilityState={{ checked: on }}
            onPress={() => onChange(option.value)}
            hitSlop={{ top: 8, bottom: 8 }}
            style={{
              minHeight: 28,
              minWidth: 44,
              paddingHorizontal: 10,
              borderRadius: 7,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: on ? tokens.surface2 : "transparent",
            }}
          >
            <Text style={{ color: on ? tokens.text : tokens.textMuted, fontSize: 14 }}>
              {option.text}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
