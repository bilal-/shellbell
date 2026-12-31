import { noUsableMacTerminal, visibleTerminalsText } from "@shellbell/protocol";
import { FlashList } from "@shopify/flash-list";
import { useFocusEffect, useRouter } from "expo-router";
import type { ReactNode } from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useShallow } from "zustand/react/shallow";
import { opensInChat, type PreopenSession } from "../conversation/preopen";
import { connectionManager } from "../net/manager";
import { unpairComputer } from "../net/unpair-computer";
import { useChosenModes } from "../store/chosen-modes";
import { type SessionListView, useComputersStore, useUiStore } from "../store/computers";
import { useConnectionsStore } from "../store/connections";
import { useNetworkStore } from "../store/network";
import { tokens } from "../theme/tokens";
import { AppIcon } from "../ui/AppIcon";
import { SpokenChange } from "../ui/announce";
import { EmptyState } from "../ui/EmptyState";
import { useMinuteClock } from "../ui/minute-clock";
import { NewSessionSheet } from "../ui/NewSessionSheet";
import { SessionDetailsSheet, SessionFilterRow } from "../ui/SessionDetailsSheet";
import { SessionRow } from "../ui/SessionRow";
import { StatusOverlay } from "../ui/StatusOverlay";
import { useSteadyRows } from "../ui/steady-rows";
import { TerminalSetupNotice } from "../ui/TerminalSetupNotice";
import { TransportStatus } from "../ui/TransportStatus";
import { usePauseShown } from "../ui/usePauseShown";
import {
  agentRows,
  agentSessions,
  reportsAgentStates,
  settleOrder,
  waitingCount,
} from "../util/agents-view";
import { backendLabel } from "../util/backends";
import { connectionNotice } from "../util/connection-state";
import { DEVICE } from "../util/device-word";
import { groupLabel } from "../util/session-label";
import {
  filterOptions,
  matchesFilter,
  type SessionType,
  sessionTypes,
} from "../util/session-types";
import { terminalRows } from "../util/terminal-rows";
import { AppsList } from "../web/AppsList";
import { PAGES_ENABLED } from "../web/enabled";
import { registeredApps } from "../web/page-catalog";
import { listView } from "./list-view";
import { preopenChat } from "./preopen-chat";
import { ViewSwitch } from "./ViewSwitch";

/** What the button under a connection error does: dial again, read the saved keys again, or pair again. */
type ErrorAction = "retry" | "read-keys" | "re-pair";
const LOADING = "Loading sessions…";
const WAKE_IT =
  "Wake it and check that Shellbell is running there. This list opens by itself once it is.";
const NOT_ALL_LISTED =
  "Can’t see all sessions right now. Your computer has more than it can list at once.";
const NO_AGENTS =
  "No agents running. Start one in a terminal, for example by typing claude, and it appears here.";
/** Said when rows arrive where the list was waiting for them. */
const LISTED = "Sessions loaded.";
const ERROR_LABELS: Record<ErrorAction, string> = {
  retry: "Retry",
  "read-keys": "Retry",
  "re-pair": "Re-pair",
};
const RELAY_ERROR = {
  text: "The connection service refused to connect.",
  action: "retry",
} as const;
const ERROR_COPY: Record<string, { text: string; action: ErrorAction }> = {
  unpaired: { text: `This ${DEVICE} was unpaired on the computer.`, action: "re-pair" },
  "re-pair": {
    text: "This computer's pairing has changed, as happens when Shellbell is set up again there. Pair it again.",
    action: "re-pair",
  },
  superseded: { text: "A newer Shellbell connection took over from this one.", action: "retry" },
  rejected: {
    text: `This ${DEVICE} is no longer accepted. Pair it with your computer again.`,
    action: "re-pair",
  },
  relay: RELAY_ERROR,
  "upgrade-required": {
    text: `This ${DEVICE} was paired by an older version of Shellbell. Pair it again to reconnect.`,
    action: "re-pair",
  },
  storage: { text: "Shellbell could not read this computer's saved pairing.", action: "read-keys" },
};

/** The floating New session button; the list scrolls its last row clear of it. */
const FAB_SIZE = 56;
const FAB_BOTTOM = 32;
const FAB_CLEARANCE = 16;
/** On a tablet the list keeps to a reading width, centred, so a row's pill stays near its name. */
const COLUMN = {
  flex: 1,
  width: "100%",
  maxWidth: tokens.readingWidth,
  alignSelf: "center",
} as const;
/**
 * FlashList otherwise keeps its top row in place when rows arrive above it, such as a group
 * header for a second session, so a list at the top opens part-way down. Steady rows already
 * hold the list still under a finger.
 */
const NO_POSITION_HOLD = { disabled: true } as const;

/**
 * The Agents order, held still while the list is on screen so a tap lands on the row it was
 * aimed at: new agents join at the end and ended ones leave (see `settleOrder`). It re-sorts
 * when the list comes into view, on pull-to-refresh, and when `resetKey` (the filter, which tab
 * shows, and the session open beside it) changes.
 */
function useSettledOrder(
  ids: readonly string[],
  resetKey: string,
): { order: string[]; resort: () => void } {
  const shown = useRef<string[] | null>(null);
  const reset = useRef(resetKey);
  const latest = useRef(ids);
  latest.current = ids;
  const [, resorted] = useState(0);
  const resort = useCallback(() => {
    shown.current = [...latest.current];
    resorted((n) => n + 1);
  }, []);
  useFocusEffect(resort);
  if (reset.current !== resetKey) {
    reset.current = resetKey;
    shown.current = null;
  }
  shown.current = shown.current ? settleOrder(shown.current, ids) : [...ids];
  return { order: shown.current, resort };
}

/**
 * A computer's agents, terminals and apps: a screen of its own on a phone, or a column beside the
 * open session on a tablet. Keep one per computer (`key={fp}`).
 */
export function SessionList({
  fp,
  onOpen,
  beside = false,
  selectedId = null,
}: {
  fp: string;
  onOpen: (sessionId: string) => void;
  /** In a narrow column next to the session it opened. */
  beside?: boolean;
  /** The session open beside the list. */
  selectedId?: string | null;
}) {
  const insets = useSafeAreaInsets();
  const network = useNetworkStore((s) => s.snapshot);
  const router = useRouter();
  const [showNewSession, setShowNewSession] = useState(false);
  // A notification tap can open a session over this list; the sheet must not wait behind it.
  // Not until the screen says so: a list first drawn behind another screen never hears of focus.
  const [focused, setFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => {
        setFocused(false);
        setShowNewSession(false);
      };
    }, []),
  );
  // Beside a session the list never loses focus, so the session opened there says it instead.
  const [sheetFor, setSheetFor] = useState(selectedId);
  if (sheetFor !== selectedId) {
    setSheetFor(selectedId);
    setShowNewSession(false);
  }
  const computer = useComputersStore((s) => s.computers.find((c) => c.fp === fp));
  // Only what the list shows: an open session's terminal frames patch the same connection, and
  // must not redraw the list hidden under it.
  const conn = useConnectionsStore(
    useShallow((s) => {
      const c = s.byComputer[fp];
      return c
        ? {
            hello: c.hello,
            sessions: c.sessions,
            sessionsComplete: c.sessionsComplete,
            sessionsListed: c.sessionsListed,
            status: c.status,
            error: c.error,
            offlineReason: c.offlineReason,
            unread: c.unread,
          }
        : undefined;
    }),
  );
  /** Derived here, from the whole connection, so they redraw only when their answer changes. */
  const dimmed = usePauseShown(fp);
  const notice = useConnectionsStore((s) =>
    connectionNotice(s.byComputer[fp], network, computer?.name),
  );
  const accentKey = (computer?.accent ?? "emerald") as keyof typeof tokens.accents;
  const accent = tokens.accents[accentKey] ?? tokens.accents.emerald;
  const openSession = (session: PreopenSession) => {
    preopenChat(fp, session, conn?.hello);
    onOpen(session.id);
  };
  const catalogHello = conn?.hello?.backendCatalog;
  const allSessions = conn?.sessions ?? [];
  // Newer computers say which agents report their own state; older ones keep today's words.
  const reportsStates = reportsAgentStates(conn);
  const allAgents = useMemo(
    () => agentSessions(conn?.sessions ?? [], reportsStates),
    [conn?.sessions, reportsStates],
  );
  const chosen = useUiStore((s) => s.sessionViews[fp]);
  const apps = useMemo(() => registeredApps(conn?.hello, PAGES_ENABLED), [conn?.hello]);
  const hasApps = apps.length > 0;
  const view = listView(chosen, {
    sessions: allSessions.length,
    agents: allAgents.length,
    apps: apps.length,
    listing: conn?.status === "online" && !conn.sessionsListed,
  });
  // The filter offers only types the rows in this tab have.
  const options = useMemo(
    () => filterOptions(view === "agents" ? allAgents : (conn?.sessions ?? []), catalogHello),
    [view, allAgents, conn?.sessions, catalogHello],
  );
  // One filter at a time; a type the list no longer has clears it.
  const [chosenFilter, setFilter] = useState<SessionType | null>(null);
  const filter =
    chosenFilter &&
    options.some((o) => o.kind === chosenFilter.kind && o.value === chosenFilter.value)
      ? chosenFilter
      : null;
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const details = detailsId ? (allSessions.find((s) => s.id === detailsId) ?? null) : null;
  // The owner's Chat or Terminal picks, so a row's hint follows a pick made in its session.
  const picks = useChosenModes((s) => s.entries);
  const rowExtras = (session: (typeof allSessions)[number]) => ({
    types: sessionTypes(session, catalogHello),
    // A pill filters only when the filter row offers its type; otherwise the tap would do nothing.
    filterable: (type: SessionType) =>
      options.some((o) => o.kind === type.kind && o.value === type.value),
    onFilter: (type: SessionType) => setFilter(type),
    onDetails: () => setDetailsId(session.id),
    compact: beside,
    selected: session.id === selectedId,
    hint: fp && opensInChat(fp, session, conn?.hello, picks) ? "Open chat" : "Open terminal",
  });
  // `said` is what the list has turned into; it is spoken when that happens by itself. The
  // banner above already says the connection's own state.
  const withStatus = (content: ReactNode, said: string | null = null) => (
    <View
      style={{
        flex: 1,
        backgroundColor: tokens.bg,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      {/* A session open beside the list says itself that the connection is paused. */}
      {beside && selectedId ? null : <TransportStatus fp={fp} pausedOnly={beside} />}
      <View testID="session-column" style={COLUMN}>
        {showSwitch ? (
          <ViewSwitch view={view} waiting={waiting} hasApps={hasApps} onChange={setView} />
        ) : null}
        {view !== "apps" ? <TerminalSetupNotice setup={conn?.hello?.terminalSetup} /> : null}
        {view !== "apps" && showSwitch && options.length ? (
          <SessionFilterRow
            options={options}
            filter={filter}
            onChange={(next) => setFilter(next as SessionType | null)}
            oneLine={beside}
          />
        ) : null}
        {/* A tab the owner chose is an arrival, and so is coming back from another screen. */}
        <SpokenChange key={chosen ?? ""} text={said} quiet={!focused} />
        {content}
      </View>
      <SessionDetailsSheet
        session={details}
        catalog={catalogHello}
        onClose={() => setDetailsId(null)}
      />
      <NewSessionSheet
        // Opening another session beside the list ends this sheet, and any tab it still waits for.
        key={beside ? selectedId : undefined}
        fp={fp}
        visible={showNewSession}
        onClose={() => setShowNewSession(false)}
        onCreated={onOpen}
      />
    </View>
  );

  const rows = useMemo(() => {
    const catalog = conn?.hello?.backendCatalog;
    return terminalRows(
      (conn?.sessions ?? []).filter((s) => matchesFilter(s, filter, catalog)),
      (backend) => backendLabel(backend, catalog),
    );
  }, [conn?.sessions, conn?.hello?.backendCatalog, filter]);

  const agents = useMemo(
    () => allAgents.filter((s) => matchesFilter(s, filter, conn?.hello?.backendCatalog)),
    [allAgents, filter, conn?.hello?.backendCatalog],
  );
  const waiting = waitingCount(conn?.sessions ?? [], reportsStates);
  const setView = (next: SessionListView) => useUiStore.getState().setSessionView(fp, next);
  // Switching tabs leaves the route focused, so Agents re-sorts as it comes into view here.
  const { order: agentOrder, resort: resortAgents } = useSettledOrder(
    agents.map((s) => s.id),
    // Opening a session beside the list is the end of a tap, so waiting agents can come up then.
    `${selectedId ?? ""}|${view === "agents"}|${filter ? `${filter.kind}:${filter.value}` : ""}`,
  );
  const orderKey = agentOrder.join("\n");
  // Ages and dimming move with the clock, not only when the computer sends something.
  const now = useMinuteClock(view === "agents");
  const catalog = conn?.hello?.backendCatalog;
  const agentList = useMemo(() => {
    const byId = new Map(agents.map((s) => [s.id, s]));
    // The settled order arrives as a fresh array each render; its joined ids are the key.
    return agentRows(
      (orderKey ? orderKey.split("\n") : []).flatMap((id) => byId.get(id) ?? []),
      {
        reportsStates,
        now,
        placeOf: (s) => groupLabel(backendLabel(s.backend, catalog), s).name,
      },
    );
  }, [agents, orderKey, reportsStates, now, catalog]);
  // Rows hold still under a finger, and a tap aimed before they moved opens nothing.
  const steadyAgents = useSteadyRows(agentList, (row) => row.session.id);
  const steadyRows = useSteadyRows(rows, (row) => row.key);
  const showSwitch = !(conn?.status === "error" && conn.error);

  const newSession = () => setShowNewSession(true);

  // Pairing refuses a computer that still has a record here, so finish unpairing first.
  const rePair = () => {
    if (!computer) {
      router.push("/pair");
      return;
    }
    Alert.alert(
      "Re-pair this computer?",
      `Shellbell will unpair it on this ${DEVICE}, then you can scan its QR code again.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Re-pair",
          style: "destructive",
          onPress: async () => {
            try {
              await unpairComputer(computer);
              router.replace("/pair");
            } catch {
              Alert.alert(
                "Could not finish unpairing",
                "Unpair this computer in its settings, then scan its QR code again.",
              );
            }
          },
        },
      ],
    );
  };

  const errored = conn?.status === "error" && conn.error;
  if (errored) {
    const copy = ERROR_COPY[conn.error ?? "relay"] ?? RELAY_ERROR;
    const act: Record<ErrorAction, () => void> = {
      retry: () => connectionManager.get(fp)?.connect(),
      "read-keys": () => connectionManager.readKeysAgain(fp),
      "re-pair": rePair,
    };
    return withStatus(
      <EmptyState
        text={copy.text}
        action={{ label: ERROR_LABELS[copy.action], onPress: act[copy.action] }}
      />,
      copy.text,
    );
  }
  if (view === "apps") {
    return withStatus(
      <View style={{ flex: 1, backgroundColor: tokens.bg }}>
        <AppsList fp={fp} pages={apps} />
        {dimmed ? <StatusOverlay tone="muted" /> : null}
      </View>,
      LISTED,
    );
  }
  // Connected, but on a slow connection the list itself is still to come.
  if (allSessions.length === 0 && conn?.status === "online" && !conn.sessionsListed)
    return withStatus(<EmptyState text={LOADING} />, LOADING);
  if (view === "terminals" && allSessions.length === 0 && conn?.status === "online") {
    const text = noUsableMacTerminal(conn?.hello?.terminalSetup ?? [])
      ? "No terminal sessions yet."
      : `No terminal sessions yet. ${visibleTerminalsText(conn?.hello?.terminalSetup, DEVICE)}`;
    return withStatus(
      <EmptyState text={text} action={{ label: "New session", onPress: newSession }} />,
      text,
    );
  }
  if (allSessions.length === 0 && conn?.status !== "online") {
    const asleep = network.internet !== "offline" && conn?.offlineReason === "computer";
    return withStatus(
      <EmptyState text={asleep ? `${notice}. ${WAKE_IT}` : notice} />,
      asleep ? WAKE_IT : null,
    );
  }

  if (view === "agents") {
    if (!agentList.length)
      return withStatus(
        conn?.sessionsComplete === false ? (
          <EmptyState text={NOT_ALL_LISTED} />
        ) : (
          <EmptyState
            text={NO_AGENTS}
            // "In a terminal": one already open is shown, not covered by the way to open another.
            action={
              allSessions.length
                ? { label: "Show terminals", onPress: () => setView("terminals") }
                : {
                    label: "Open a terminal",
                    onPress: () => {
                      setView("terminals");
                      newSession();
                    },
                  }
            }
          />
        ),
        conn?.sessionsComplete === false ? NOT_ALL_LISTED : NO_AGENTS,
      );
    return withStatus(
      <View style={{ flex: 1, backgroundColor: tokens.bg }} {...steadyAgents.touch}>
        <FlashList
          data={steadyAgents.rows}
          keyExtractor={(row) => row.session.id}
          maintainVisibleContentPosition={NO_POSITION_HOLD}
          // Pulling down puts the list back in order: waiting first, then the most active.
          refreshing={false}
          onRefresh={resortAgents}
          contentContainerStyle={{ padding: 12, paddingBottom: 24 + insets.bottom }}
          renderItem={({ item: row }) => (
            <SessionRow
              session={row.session}
              backend={backendLabel(row.session.backend, catalog)}
              accent={accent}
              unread={(conn?.unread[row.session.id] ?? 0) > 0}
              status={{ label: row.label, tone: row.tone }}
              place={row.place}
              dim={row.dim}
              {...rowExtras(row.session)}
              onPress={() => {
                if (!steadyAgents.landed()) return;
                openSession(row.session);
              }}
            />
          )}
        />
        {dimmed ? <StatusOverlay tone="muted" /> : null}
      </View>,
      LISTED,
    );
  }

  return withStatus(
    <View style={{ flex: 1, backgroundColor: tokens.bg }} {...steadyRows.touch}>
      <FlashList
        data={steadyRows.rows}
        keyExtractor={(r) => r.key}
        getItemType={(r) => r.kind}
        maintainVisibleContentPosition={NO_POSITION_HOLD}
        contentContainerStyle={{
          padding: 12,
          paddingBottom: FAB_BOTTOM + FAB_SIZE + FAB_CLEARANCE + insets.bottom,
        }}
        ListFooterComponent={
          <Text style={{ color: tokens.textMuted, fontSize: 13, lineHeight: 19, marginTop: 20 }}>
            {`Missing a terminal? ${visibleTerminalsText(conn?.hello?.terminalSetup, DEVICE)}`}
          </Text>
        }
        renderItem={({ item }) => {
          if (item.kind === "header") {
            return (
              <View>
                <Text
                  numberOfLines={1}
                  accessibilityRole="header"
                  accessibilityLabel={item.spoken}
                  style={{
                    color: tokens.textMuted,
                    fontSize: 12,
                    letterSpacing: 1,
                    marginTop: 12,
                    marginBottom: 6,
                  }}
                >
                  {item.name ? (
                    <>
                      {`${item.backend} · `}
                      {/* A workspace keeps its own spelling (`webBooks`); only the backend is capitals. */}
                      <Text style={{ color: tokens.text, letterSpacing: 0.2 }}>{item.name}</Text>
                      {item.shownIn ? ` · ${item.shownIn}` : null}
                    </>
                  ) : (
                    `${item.backend}${item.shownIn ? ` · ${item.shownIn}` : ""}`
                  )}
                </Text>
              </View>
            );
          }
          return (
            <View>
              <SessionRow
                session={item.s}
                backend={backendLabel(item.s.backend, conn?.hello?.backendCatalog)}
                accent={accent}
                unread={(conn?.unread[item.s.id] ?? 0) > 0}
                {...rowExtras(item.s)}
                onPress={() => {
                  if (steadyRows.landed()) openSession(item.s);
                }}
              />
            </View>
          );
        }}
      />
      {/* The transport banner above the list already explains the pause. */}
      {dimmed ? <StatusOverlay tone="muted" /> : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="New session"
        onPress={newSession}
        style={{
          position: "absolute",
          right: 20,
          bottom: FAB_BOTTOM,
          width: FAB_SIZE,
          height: FAB_SIZE,
          borderRadius: FAB_SIZE / 2,
          // spec 10.9: the computer's accent tints exactly card stripe, session dot, cursor, send
          // button and connection indicator — this "+" is a fixed brand action, like the pairing
          // FAB on the computers list, not a sixth accented surface.
          backgroundColor: tokens.accents.emerald,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <AppIcon name="plus" color={tokens.bg} size={26} />
      </Pressable>
    </View>,
    LISTED,
  );
}
