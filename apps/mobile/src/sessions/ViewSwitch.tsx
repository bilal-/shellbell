import { Pressable, Text, View } from "react-native";
import type { SessionListView } from "../store/computers";
import { tokens } from "../theme/tokens";
import { useTextScale } from "../ui/text-scale";

/** Per-computer views, with Apps only for a supported nonempty catalog. */
export function ViewSwitch({
  view,
  waiting,
  hasApps,
  onChange,
}: {
  view: SessionListView;
  waiting: number;
  hasApps: boolean;
  onChange: (view: SessionListView) => void;
}) {
  const badge = Math.round(18 * useTextScale());
  const tab = (name: SessionListView, label: string) => (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={{ selected: view === name }}
      accessibilityLabel={
        name === "agents" && waiting ? `${label}, ${waiting} waiting for you` : label
      }
      onPress={() => onChange(name)}
      style={{
        flex: 1,
        minHeight: 44,
        borderRadius: 8,
        alignItems: "center",
        justifyContent: "center",
        flexDirection: "row",
        gap: 6,
        backgroundColor: view === name ? tokens.surface2 : "transparent",
      }}
    >
      {/* Narrow beside a session: a word gets smaller rather than breaking in two. */}
      <Text
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.5}
        style={{
          flexShrink: 1,
          color: view === name ? tokens.text : tokens.textMuted,
          fontSize: 14,
        }}
      >
        {label}
      </Text>
      {name === "agents" && waiting ? (
        <View
          style={{
            minWidth: badge,
            height: badge,
            borderRadius: badge / 2,
            paddingHorizontal: 5,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: tokens.accents.amber,
          }}
        >
          <Text style={{ color: tokens.bg, fontSize: 11, fontWeight: "600" }}>{waiting}</Text>
        </View>
      ) : null}
    </Pressable>
  );
  return (
    <View
      accessibilityRole="tablist"
      style={{
        flexDirection: "row",
        gap: 4,
        padding: 3,
        marginHorizontal: 12,
        marginTop: 8,
        borderRadius: 10,
        backgroundColor: tokens.surface,
      }}
    >
      {tab("agents", "Agents")}
      {tab("terminals", "Terminals")}
      {hasApps ? tab("apps", "Apps") : null}
    </View>
  );
}
