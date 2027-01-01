import type { BackendDescriptor, SessionInfoLoose } from "@shellbell/protocol";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useCloseWhenHidden } from "../security/screen-hidden";
import { tokens } from "../theme/tokens";
import { sessionTitle } from "../util/session-label";
import { sessionDetails } from "../util/session-types";
import { Sheet } from "./Sheet";

/** Everything the list knows about one session, from the (i) at the end of its row. */
export function SessionDetailsSheet({
  session,
  catalog,
  onClose,
}: {
  session: SessionInfoLoose | null;
  catalog?: readonly BackendDescriptor[];
  onClose: () => void;
}) {
  const hidden = useCloseWhenHidden(session !== null, onClose);
  return (
    <Sheet
      visible={session !== null && !hidden}
      onClose={onClose}
      dismissLabel="Close session details"
      accessibilityLabel="Session details"
    >
      {session ? (
        <>
          {/* Done stays put; the details scroll when they are taller than the screen. */}
          <ScrollView
            testID="session-details"
            style={{ flexGrow: 0, flexShrink: 1 }}
            contentContainerStyle={{ gap: 12 }}
          >
            <Text
              accessibilityRole="header"
              style={{ color: tokens.text, fontSize: 20, fontWeight: "600" }}
            >
              {sessionTitle(session)}
            </Text>
            {sessionDetails(session, catalog).map((line) => (
              <View key={line.label} accessible style={{ gap: 2 }}>
                <Text style={{ color: tokens.textMuted, fontSize: 13 }}>{line.label}</Text>
                <Text selectable style={{ color: tokens.text, fontSize: 15 }}>
                  {line.value}
                </Text>
              </View>
            ))}
          </ScrollView>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Done"
            onPress={onClose}
            style={{ minHeight: 48, alignItems: "center", justifyContent: "center" }}
          >
            <Text style={{ color: tokens.text, fontSize: 15 }}>Done</Text>
          </Pressable>
        </>
      ) : null}
    </Sheet>
  );
}

/** The filter row: one type at a time, with All to clear. */
export function SessionFilterRow({
  options,
  filter,
  onChange,
  oneLine = false,
}: {
  options: readonly { kind: string; value: string; label: string }[];
  filter: { kind: string; value: string } | null;
  onChange: (next: { kind: string; value: string; label: string } | null) => void;
  /** In a narrow column: the types scroll sideways rather than push the sessions down. */
  oneLine?: boolean;
}) {
  const chip = (key: string, label: string, selected: boolean, onPress: () => void) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityLabel={label === "All" ? "Show all sessions" : `Show only ${label}`}
      accessibilityState={{ selected }}
      onPress={onPress}
      // 32 tall to look at, 44 to hit.
      hitSlop={{ top: 6, bottom: 6 }}
      style={{
        minHeight: 32,
        minWidth: 44,
        alignItems: "center",
        paddingHorizontal: 12,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: selected ? tokens.text : tokens.border,
        backgroundColor: selected ? tokens.surface2 : "transparent",
        justifyContent: "center",
      }}
    >
      <Text style={{ color: selected ? tokens.text : tokens.textMuted, fontSize: 13 }}>
        {label}
      </Text>
    </Pressable>
  );
  const chips = (
    <>
      {chip("all", "All", filter === null, () => onChange(null))}
      {options.map((option) =>
        chip(
          `${option.kind}:${option.value}`,
          option.label,
          filter?.kind === option.kind && filter.value === option.value,
          () => onChange(option),
        ),
      )}
    </>
  );
  // Room for each chip's touch area, which stops at this row's edge and at the next line's.
  const row = {
    flexDirection: "row",
    columnGap: 6,
    rowGap: 12,
    paddingHorizontal: 12,
    paddingVertical: 6,
  } as const;
  return oneLine ? (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      testID="session-filter"
      style={{ flexGrow: 0 }}
      contentContainerStyle={row}
    >
      {chips}
    </ScrollView>
  ) : (
    <View testID="session-filter" style={{ ...row, flexWrap: "wrap" }}>
      {chips}
    </View>
  );
}
