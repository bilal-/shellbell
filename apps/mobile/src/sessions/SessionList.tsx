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
import { EmptyState } from "../ui/EmptyState";
import { useMinuteClock } from "../ui/minute-clock";
import { NewSessionSheet } from "../ui/NewSessionSheet";
import { SessionDetailsSheet, SessionFilterRow } from "../ui/SessionDetailsSheet";
import { SessionRow } from "../ui/SessionRow";
import { StatusOverlay } from "../ui/StatusOverlay";
import { useSteadyRows } from "../ui/steady-rows";
import { TerminalSetupNotice } from "../ui/TerminalSetupNotice";
import { TransportStatus } from "../ui/TransportStatus";
import { agentRows, agentSessions, settleOrder, waitingCount } from "../util/agents-view";
import { backendLabel } from "../util/backends";
import { connectionNotice } from "../util/connection-state";
import { groupLabel, sessionTitle } from "../util/session-label";
import {
  filterOptions,
  matchesFilter,
  type SessionType,
  sessionTypes,
} from "../util/session-types";
import { transportPaused } from "../util/transport-state";
import { AppsList } from "../web/AppsList";
import { PAGES_ENABLED } from "../web/enabled";
import { registeredApps } from "../web/page-catalog";

import { preopenChat } from "./preopen-chat";

const ERROR_COPY: Record<string, { text: string; action?: string }> = {
  unpaired: { text: "This phone was unpaired on the computer.", action: "Re-pair" },
  "re-pair": { text: "This computer's keys are out of sync.", action: "Re-pair" },
  superseded: { text: "This computer is open in another Shellbell session.", action: "Retry" },
  rejected: { text: "The relay rejected this phone's identity.", action: "Re-pair" },
  relay: { text: "The relay refused the connection.", action: "Retry" },
  "upgrade-required": {
    text: "This phone was paired by an older version of Shellbell. Pair it again to reconnect.",
    action: "Re-pair",
  },
  storage: {
    text: "Shellbell could not read this computer's saved pairing. Unlock your phone, then leave Shellbell and come back.",
  },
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
 * when the list comes into view, on pull-to-refresh, and when `resetKey` (the filter, and which
 * tab shows) changes.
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

/** Per-computer views, with Apps only for a supported nonempty catalog. */
function ViewSwitch({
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
      <Text style={{ color: view === name ? tokens.text : tokens.textMuted, fontSize: 14 }}>
        {label}
      </Text>
      {name === "agents" && waiting ? (
        <View
          style={{
            minWidth: 18,
            height: 18,
            borderRadius: 9,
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
  useFocusEffect(useCallback(() => () => setShowNewSession(false), []));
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
            status: c.status,
            error: c.error,
            offlineReason: c.offlineReason,
            unread: c.unread,
          }
        : undefined;
    }),
  );
  /** Derived here, from the whole connection, so they redraw only when their answer changes. */
  const dimmed = useConnectionsStore((s) => transportPaused(s.byComputer[fp]));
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
  const reportsStates = conn?.sessionsComplete != null;
  const allAgents = useMemo(
    () => agentSessions(conn?.sessions ?? [], reportsStates),
    [conn?.sessions, reportsStates],
  );
  const chosen = useUiStore((s) => s.sessionViews[fp]);
  const apps = useMemo(() => registeredApps(conn?.hello, PAGES_ENABLED), [conn?.hello]);
  const hasApps = apps.length > 0;
  const fallbackView = allAgents.length ? "agents" : "terminals";
  const defaultView = !allSessions.length && hasApps ? "apps" : fallbackView;
  // A saved Apps choice may outlive its registration or this phone's support.
  const view: SessionListView =
    chosen === "apps" && !hasApps ? fallbackView : (chosen ?? defaultView);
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
  const withStatus = (content: ReactNode) => (
    <View
      style={{
        flex: 1,
        backgroundColor: tokens.bg,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      {/* Beside a session, its header shows the route; here only a pause needs saying. */}
      <TransportStatus fp={fp} pausedOnly={beside} />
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
    const list = (conn?.sessions ?? []).filter((s) =>
      matchesFilter(s, filter, conn?.hello?.backendCatalog),
    );
    type Row =
      | { kind: "header"; key: string; backend: string; name?: string; shownIn?: string }
      | { kind: "session"; key: string; s: (typeof list)[number] };
    const out: Row[] = [];
    const groupOf = (s: (typeof list)[number]) => `${s.backend}:${s.windowId}`;
    const sizes = new Map<string, number>();
    for (const s of list) sizes.set(groupOf(s), (sizes.get(groupOf(s)) ?? 0) + 1);
    let lastGroup = "";
    for (const s of list) {
      const group = groupOf(s);
      if (group !== lastGroup) {
        const label = groupLabel(backendLabel(s.backend, conn?.hello?.backendCatalog), s);
        // "HERDR · shellbell" above a lone "shellbell" row says nothing the row does not, unless
        // it also says which app shows it.
        if (sizes.get(group) !== 1 || label.name !== sessionTitle(s) || label.shownIn)
          out.push({ kind: "header", key: `h:${group}`, ...label });
        lastGroup = group;
      }
      out.push({ kind: "session", key: s.id, s });
    }
    return out;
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
    `${view === "agents"}|${filter ? `${filter.kind}:${filter.value}` : ""}`,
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
      "Shellbell will unpair it on this phone, then you can scan its QR code again.",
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
    const copy = ERROR_COPY[conn.error ?? "relay"] ?? ERROR_COPY.relay;
    return withStatus(
      <EmptyState
        text={copy?.text ?? "The connection failed."}
        action={
          copy?.action
            ? {
                label: copy.action,
                onPress: () =>
                  copy.action === "Retry" ? connectionManager.get(fp)?.connect() : rePair(),
              }
            : undefined
        }
      />,
    );
  }
  if (view === "apps") {
    return withStatus(
      <View style={{ flex: 1, backgroundColor: tokens.bg }}>
        <AppsList fp={fp} pages={apps} />
        {dimmed ? <StatusOverlay tone="muted" /> : null}
      </View>,
    );
  }
  if (view === "terminals" && allSessions.length === 0 && conn?.status === "online") {
    return withStatus(
      <EmptyState
        text={
          noUsableMacTerminal(conn?.hello?.terminalSetup ?? [])
            ? "No terminal sessions yet."
            : `No terminal sessions yet. ${visibleTerminalsText(conn?.hello?.terminalSetup)}`
        }
        action={{ label: "New session", onPress: newSession }}
      />,
    );
  }
  if (allSessions.length === 0 && conn?.status !== "online")
    return withStatus(
      <EmptyState
        text={
          network.internet !== "offline" && conn?.offlineReason === "computer"
            ? `${notice}. Wake it and check that Shellbell is running there. This list opens by itself once it is.`
            : notice
        }
      />,
    );

  if (view === "agents") {
    if (!agentList.length)
      return withStatus(
        conn?.sessionsComplete === false ? (
          <EmptyState text="Can’t see all sessions right now. Your computer has more than it can list at once." />
        ) : (
          <EmptyState
            text="No agents running. Start one in a terminal, for example by typing claude, and it appears here."
            action={{
              label: "Open a terminal",
              onPress: () => {
                setView("terminals");
                newSession();
              },
            }}
          />
        ),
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
            {`Missing a terminal? ${visibleTerminalsText(conn?.hello?.terminalSetup)}`}
          </Text>
        }
        renderItem={({ item }) => {
          if (item.kind === "header") {
            return (
              <View>
                <Text
                  numberOfLines={1}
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
  );
}
