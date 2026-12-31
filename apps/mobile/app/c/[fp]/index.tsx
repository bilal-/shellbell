import { useLocalSearchParams, useRouter } from "expo-router";
import { Text, View } from "react-native";
import { SessionList } from "../../../src/sessions/SessionList";
import { useConnectionsStore } from "../../../src/store/connections";
import { tokens } from "../../../src/theme/tokens";
import { emptyPaneText, useSplitView } from "../../../src/ui/split-view";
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
  const status = useConnectionsStore((s) => s.byComputer[fp ?? ""]?.status);
  const sessions = useConnectionsStore((s) => s.byComputer[fp ?? ""]?.sessions.length ?? 0);
  const prompt = emptyPaneText(status ? { status, sessions } : undefined);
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
        {prompt ? <Text style={{ color: tokens.textMuted, fontSize: 15 }}>{prompt}</Text> : null}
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
