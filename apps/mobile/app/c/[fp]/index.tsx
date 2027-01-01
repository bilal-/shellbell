import { useLocalSearchParams, useRouter } from "expo-router";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { useShallow } from "zustand/react/shallow";
import { listView, rowsToChoose } from "../../../src/sessions/list-view";
import { SessionList } from "../../../src/sessions/SessionList";
import { useUiStore } from "../../../src/store/computers";
import { useConnectionsStore } from "../../../src/store/connections";
import { tokens } from "../../../src/theme/tokens";
import { emptyPaneText, useSplitView } from "../../../src/ui/split-view";
import { agentSessions, reportsAgentStates } from "../../../src/util/agents-view";
import { sidToRoute } from "../../../src/util/routes";
import { PAGES_ENABLED } from "../../../src/web/enabled";
import { registeredApps } from "../../../src/web/page-catalog";

/**
 * One list per computer. The router can show another computer in this screen, as when a
 * notification for it is tapped here; its rows, order, filter and sheets start afresh rather
 * than carrying over the last computer's. With the list beside it, this is the empty pane.
 */
export default function Sessions() {
  const { fp } = useLocalSearchParams<{ fp: string }>();
  const router = useRouter();
  const { split } = useSplitView();
  if (split) return <EmptyPane fp={fp ?? ""} />;
  return (
    <SessionList
      key={fp}
      fp={fp ?? ""}
      onOpen={(sessionId) => router.push(`/c/${fp}/s/${sidToRoute(sessionId)}`)}
    />
  );
}

/** The pane beside the list with no session open in it. */
function EmptyPane({ fp }: { fp: string }) {
  // Only what the list's tab depends on: a session's frames patch the same connection.
  const conn = useConnectionsStore(
    useShallow((s) => {
      const c = s.byComputer[fp];
      return (
        c && {
          status: c.status,
          sessions: c.sessions,
          hello: c.hello,
          sessionsComplete: c.sessionsComplete,
          sessionsListed: c.sessionsListed,
        }
      );
    }),
  );
  const chosen = useUiStore((s) => s.sessionViews[fp]);
  // The rows in the tab the list beside this shows: a terminal is no agent to choose.
  const sessions = useMemo(() => {
    const counts = {
      sessions: conn?.sessions.length ?? 0,
      agents: agentSessions(conn?.sessions ?? [], reportsAgentStates(conn)).length,
      apps: registeredApps(conn?.hello, PAGES_ENABLED).length,
      listing: conn?.status === "online" && !conn.sessionsListed,
    };
    return rowsToChoose(listView(chosen, counts), counts);
  }, [conn, chosen]);
  const prompt = emptyPaneText(conn ? { status: conn.status, sessions } : undefined);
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
}
