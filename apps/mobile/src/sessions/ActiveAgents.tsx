import { useMemo } from "react";
import { View } from "react-native";
import { useShallow } from "zustand/react/shallow";
import { useConnectionsStore } from "../store/connections";
import { useMinuteClock } from "../ui/minute-clock";
import { SessionRow } from "../ui/SessionRow";
import { useSteadyRows } from "../ui/steady-rows";
import { agentPhase, agentRows, agentSessions, reportsAgentStates } from "../util/agents-view";
import { backendLabel } from "../util/backends";
import { groupLabel } from "../util/session-label";
import { preopenChat } from "./preopen-chat";

/** The most one computer's card lists; its session list has the rest. */
const MOST = 5;

/** A computer's agents that wait for you, then those at work, each one tap from its session. */
export function ActiveAgents({
  fp,
  accent,
  onOpen,
}: {
  fp: string;
  accent: string;
  onOpen: (sessionId: string) => void;
}) {
  const conn = useConnectionsStore(
    useShallow((s) => {
      const c = s.byComputer[fp];
      return {
        // Rows from a computer that isn't answering may be long out of date.
        sessions: c?.status === "online" ? c.sessions : undefined,
        reportsStates: reportsAgentStates(c),
        hello: c?.hello,
        unread: c?.unread,
      };
    }),
  );
  const { sessions, reportsStates, hello } = conn;
  const catalog = hello?.backendCatalog;
  const active = useMemo(
    () =>
      agentSessions(sessions ?? [], reportsStates)
        .filter((s) => ["waiting", "working"].includes(agentPhase(s, reportsStates)))
        .slice(0, MOST),
    [sessions, reportsStates],
  );
  const now = useMinuteClock(active.length > 0);
  const rows = useMemo(
    () =>
      agentRows(active, {
        reportsStates,
        now,
        placeOf: (s) => groupLabel(backendLabel(s.backend, catalog), s).name,
      }),
    [active, reportsStates, now, catalog],
  );
  // Rows hold still under a finger, and a tap aimed before they moved opens nothing.
  const steady = useSteadyRows(rows, (row) => row.session.id);
  if (!steady.rows.length) return null;
  return (
    <View testID="active-agents" style={{ marginTop: 14, overflow: "hidden" }} {...steady.touch}>
      {/* The last row's divider falls outside: the card's edge is already there. */}
      <View style={{ marginBottom: -1 }}>
        {steady.rows.map(({ session, label, tone, place }) => (
          <SessionRow
            key={session.id}
            session={session}
            backend={backendLabel(session.backend, catalog)}
            accent={accent}
            unread={(conn.unread?.[session.id] ?? 0) > 0}
            status={{ label, tone }}
            place={place}
            hint="Open session"
            onPress={() => {
              if (!steady.landed()) return;
              preopenChat(fp, session, hello);
              onOpen(session.id);
            }}
          />
        ))}
      </View>
    </View>
  );
}
