import { useLocalSearchParams, useRouter } from "expo-router";
import { Text, View } from "react-native";
import { SessionList } from "../../../src/sessions/SessionList";
import { tokens } from "../../../src/theme/tokens";
import { useSplitView } from "../../../src/ui/split-view";
import { sidToRoute } from "../../../src/util/routes";

/**
 * One list per computer. The router can show another computer in this screen, as when a
 * notification for it is tapped here; its rows, order, filter and sheets start afresh rather
 * than carrying over the last computer's. With the list beside it, this is the empty pane.
 */
export default function Sessions() {
  const { fp } = useLocalSearchParams<{ fp: string }>();
  const router = useRouter();
  const { split } = useSplitView();
  if (split)
    return (
      <View
        testID="session-placeholder"
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: tokens.bg,
        }}
      >
        <Text style={{ color: tokens.textMuted, fontSize: 15 }}>Choose a session to open it.</Text>
      </View>
    );
  return (
    <SessionList
      key={fp}
      fp={fp ?? ""}
      onOpen={(sessionId) => router.push(`/c/${fp}/s/${sidToRoute(sessionId)}`)}
    />
  );
}
