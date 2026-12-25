import type { ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { tokens } from "../theme/tokens";

interface EmptyStateProps {
  text: string;
  action?: { label: string; onPress: () => void };
  /** What to do first, between the sentence and its action. */
  children?: ReactNode;
}

/** One sentence, one action (spec 10.9). */
export function EmptyState({ text, action, children }: EmptyStateProps) {
  const content = (
    <>
      <Text style={{ color: tokens.textMuted, fontSize: 15, textAlign: "center" }}>{text}</Text>
      {children}
      {action ? (
        <Pressable
          accessibilityRole="button"
          onPress={action.onPress}
          style={{
            backgroundColor: tokens.surface2,
            borderColor: tokens.border,
            borderWidth: 1,
            borderRadius: tokens.radius.md,
            paddingHorizontal: 16,
            paddingVertical: 10,
            minHeight: 44,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: tokens.text, fontSize: 15 }}>{action.label}</Text>
        </Pressable>
      ) : null}
    </>
  );
  // More than a sentence can outgrow a small screen at large text, so it scrolls.
  return children ? (
    <ScrollView
      style={{ flex: 1, backgroundColor: tokens.bg }}
      contentContainerStyle={{ ...centred, flexGrow: 1 }}
    >
      {content}
    </ScrollView>
  ) : (
    <View style={{ ...centred, flex: 1, backgroundColor: tokens.bg }}>{content}</View>
  );
}

const centred = { alignItems: "center", justifyContent: "center", gap: 16, padding: 24 } as const;
