import { FlashList } from "@shopify/flash-list";
import { Link, useRouter } from "expo-router";
import { Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useShallow } from "zustand/react/shallow";
import { ActiveAgents } from "../src/sessions/ActiveAgents";
import { type Computer, useComputersStore } from "../src/store/computers";
import { useConnectionsStore } from "../src/store/connections";
import { useNetworkStore } from "../src/store/network";
import { tokens } from "../src/theme/tokens";
import { AppIcon } from "../src/ui/AppIcon";
import { Card } from "../src/ui/Card";
import { EmptyState } from "../src/ui/EmptyState";
import { PairingSteps } from "../src/ui/PairingSteps";
import { Pill } from "../src/ui/Pill";
import { useSplitView } from "../src/ui/split-view";
import { reportsAgentStates, waitingCount } from "../src/util/agents-view";
import { sidToRoute } from "../src/util/routes";
import { transportPresentation } from "../src/util/transport-state";

const ERROR_TEXT: Record<string, string> = {
  unpaired: "unpaired",
  "re-pair": "re-pair needed",
  superseded: "replaced by a newer connection",
  rejected: "pair again",
  relay: "connection refused",
  "upgrade-required": "re-pair needed",
  storage: "pairing unavailable",
};

/** A lone card keeps to a reading width on a tablet, so a row's state stays near its name. */
const ALONE = { width: "100%", maxWidth: tokens.readingWidth, alignSelf: "center" } as const;

/** Selects only the label, tone and session count shown on one computer's card. */
function ComputerRow({
  item,
  columns,
  onOpen,
  onOpenSession,
}: {
  item: Computer;
  columns: number;
  onOpen: () => void;
  /** On a wide screen, which has the room: the card lists its busy agents, each one tap away. */
  onOpenSession?: (sessionId: string) => void;
}) {
  const network = useNetworkStore((s) => s.snapshot);
  const { label, direct, sessions, waiting } = useConnectionsStore(
    useShallow((s) => {
      const c = s.byComputer[item.fp];
      const transport = transportPresentation(c, network);
      const text = c?.error
        ? (ERROR_TEXT[c.error] ?? "needs attention")
        : network.internet === "offline" && c?.status !== "online"
          ? "no internet"
          : c?.offlineReason === "computer"
            ? "computer offline"
            : transport.label;
      return {
        label: text,
        direct: transport.tone === "direct",
        sessions: c?.sessions.length || c?.sessionsListed ? c.sessions.length : null,
        // Sessions of a computer that isn't answering may be long out of date.
        waiting: c?.status === "online" ? waitingCount(c.sessions, reportsAgentStates(c)) : 0,
      };
    }),
  );
  const accentKey = item.accent as keyof typeof tokens.accents;
  const accent = tokens.accents[accentKey] ?? tokens.accents.emerald;
  /** Left out until the computer has said: a card still connecting has no "0 sessions". */
  const count = sessions === null ? null : `${sessions} ${sessions === 1 ? "session" : "sessions"}`;
  // A wide card lists the agents themselves.
  const asks = waiting && !onOpenSession ? `${waiting} waiting for you` : null;
  return (
    <View testID="computer-card" style={columns > 1 ? { paddingHorizontal: 4 } : ALONE}>
      <Card accent={accent}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[item.name, label, asks, count].filter(Boolean).join(", ")}
          accessibilityHint="Open terminal sessions"
          onPress={onOpen}
          // The card's own padding opens the computer too.
          style={{ margin: -12, padding: 12 }}
        >
          <Text style={{ color: tokens.text, fontSize: 17, fontWeight: "600" }}>{item.name}</Text>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 8,
              marginTop: 6,
              alignItems: "center",
            }}
          >
            <Pill color={direct ? tokens.accents.emerald : tokens.textFaint} text={label} />
            {asks ? <Pill tone="alert" text={asks} /> : null}
            {count ? <Text style={{ color: tokens.textMuted }}>{count}</Text> : null}
          </View>
        </Pressable>
        {onOpenSession ? (
          <ActiveAgents fp={item.fp} accent={accent} onOpen={onOpenSession} />
        ) : null}
      </Card>
    </View>
  );
}

export default function Computers() {
  const insets = useSafeAreaInsets();
  const computers = useComputersStore((s) => s.computers);
  // The saved computers are read just after the first draw. Until then there is nothing to
  // say: "No computers yet." would show for a moment on every start, to someone who has some.
  const known = useComputersStore((s) => s.hydrated);
  const router = useRouter();
  const { available: wide } = useSplitView();
  const columns = wide && computers.length > 1 ? 2 : 1;
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: tokens.bg,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      {!known ? null : computers.length === 0 ? (
        <EmptyState
          text="No computers yet."
          action={{ label: "Pair a computer", onPress: () => router.push("/pair") }}
        >
          <PairingSteps />
        </EmptyState>
      ) : (
        <FlashList
          key={columns}
          numColumns={columns}
          // Cards differ in height; each goes under the shorter column.
          masonry={columns > 1}
          data={computers}
          keyExtractor={(c) => c.fp}
          contentContainerStyle={{ padding: 12, paddingBottom: 112 }}
          renderItem={({ item }) => (
            <ComputerRow
              item={item}
              columns={columns}
              onOpen={() => router.push(`/c/${item.fp}`)}
              onOpenSession={
                wide
                  ? (sessionId) => router.push(`/c/${item.fp}/s/${sidToRoute(sessionId)}`)
                  : undefined
              }
            />
          )}
        />
      )}
      {computers.length > 0 ? (
        <Link href="/pair" asChild>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Pair a computer"
            style={{
              position: "absolute",
              right: 20 + insets.right,
              bottom: 32,
              width: 56,
              height: 56,
              borderRadius: 28,
              backgroundColor: tokens.accents.emerald,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <AppIcon name="plus" color={tokens.bg} size={26} />
          </Pressable>
        </Link>
      ) : null}
    </View>
  );
}
