import {
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { FlatList, Pressable, Text, View } from "react-native";
import { agentStyle, agentTextColor } from "../agents/registry";
import { agentName } from "../input/agentPrompt";
import { useHardwareKeyboard } from "../input/useHardwareKeyboard";
import { useScreenReader } from "../input/useScreenReader";
import type { MobileConversationSnapshot } from "../net/mobile-conversation";
import { useUiStore } from "../store/computers";
import { readableOnBlack } from "../theme/contrast";
import { tokens } from "../theme/tokens";
import { LiveText } from "../ui/LiveText";
import { useTextScale } from "../ui/text-scale";
import type { TrayItem } from "./agentStatus";
import { newArrivals, noteArrivals } from "./arrivals";
import { Row } from "./ConversationRows";
import {
  AgentNameContext,
  AgentStyleContext,
  ChatColorsContext,
  CopyButtonContext,
  LiveRowContext,
  LiveTailContext,
  OpenQuestionContext,
  ReceiptContext,
  RunningActivityContext,
  TurnContext,
  WaitingCardContext,
} from "./chat-context";
import {
  type ConversationRow,
  cardQuestion,
  conversationRows,
  endedWork,
  openQuestion,
  runningJobs,
  runningNow,
  runningWork,
} from "./conversation-rows";
import { ConversationTypeContext, conversationType } from "./conversation-type";
import { FileLinkContext, type FileOpener } from "./LinkedText";
import { RiseIn } from "./motion";
import { RunningNow } from "./RunningNow";
import { newReadingPlace, OpenCardsContext, openingAt, type ReadingPlace } from "./reading-place";
import { useJump } from "./useJump";
import { useReplyAnnouncement } from "./useReplyAnnouncement";

/** How long after arriving a row still rises in when its cell first mounts. */
const ARRIVAL_MS = 400;
/**
 * Without this the list wraps the row renderer anew every time it renders, and every row's cell
 * draws again whatever it was handed. React Native's own types leave the prop out.
 */
const KEEPS_RENDERER = { strictMode: true } as object;

/** A work row, which alone can have the terminal's tail under it. */
function WorkRow({ row }: { row: ConversationRow }) {
  return <Row row={row} live={row.key === useContext(LiveRowContext)} />;
}

/** The receipt of a send, under the owner's message it is for. */
function ReceiptUnder({ id }: { id: string }) {
  const { receipt, under } = useContext(ReceiptContext);
  return under !== null && under === id ? receipt : null;
}
/** How far ahead of the top, in screen heights, older messages start loading. */
const LOAD_AHEAD_SCREENS = 2;
/** How far up from the newest row, in points, the list counts as scrolled away. */
const AWAY_PX = 160;
/** Within this of the newest row, in points, a jump there has arrived. */
const AT_NEWEST_PX = 1;
/** Each row, the strip and the list's ends share one column, centred and capped on a tablet. */
const COLUMN = { width: "100%", maxWidth: tokens.readingWidth, alignSelf: "center" } as const;

/** How to let the computer tell which Codex session a terminal shows. */
const CODEX_INTEGRATION_HINT =
  "Set up Codex on your computer in Shellbell’s Settings, or run “shellbell agents setup”. Then restart Codex.";

export function conversationUnavailable(
  snapshot: Readonly<MobileConversationSnapshot>,
  agent?: string,
): string | null {
  if (snapshot.state === "disabled") return "Full history is off on your computer.";
  if (snapshot.state === "checking") return "Checking which session this is…";
  if (snapshot.state !== "unavailable") return null;
  // Codex needs Shellbell's hook on the computer; the banner says how to add it, and stays.
  if (snapshot.reason === "unbound" && agent === "codex")
    return `Can’t show this Codex session’s full history yet. ${CODEX_INTEGRATION_HINT}`;
  if (snapshot.reason === "unbound") return "Can’t show this session’s full history.";
  if (snapshot.reason === "unsupported") return "Full history for this agent is coming soon.";
  if (snapshot.reason === "busy") return "Chat is waiting for the computer to catch up.";
  return "Chat isn’t available right now.";
}

/** What stands above the oldest message on screen: why there is no more, or that more is coming. */
function olderMessagesText(snapshot: Readonly<MobileConversationSnapshot>): string {
  if (snapshot.historyStatus === "loading") return "Loading earlier messages…";
  if (snapshot.historyStatus === "limit" || snapshot.notice === "evicted")
    return "Earlier messages are left out to keep this view within its memory limit.";
  if (snapshot.historyStatus === "unavailable")
    return "Earlier messages aren’t available right now.";
  switch (snapshot.history) {
    case "complete":
      return "Beginning of this session";
    case "unlinked":
      return "Some earlier messages couldn’t be linked to this session.";
    case "truncated":
      return "Some earlier messages could not be shown.";
    default:
      return "Earlier messages haven’t been loaded.";
  }
}

/** Plain, memory-only records. Inverted rows keep the latest reply at the bottom;
 * loading older rows preserves the visible row instead of jumping to the oldest. */
/**
 * Memoised: the session screen re-renders for every terminal frame while an agent works, and
 * the conversation only needs to when its own props change.
 */
export const ConversationView = memo(function ConversationView({
  files = null,
  ...props
}: ConversationViewProps & {
  /** Opens files the agent names; without it, paths stay plain text. */
  files?: FileOpener | null;
}) {
  return (
    <FileLinkContext.Provider value={files}>
      <Conversation {...props} />
    </FileLinkContext.Provider>
  );
});

interface ConversationViewProps {
  snapshot: Readonly<MobileConversationSnapshot>;
  onLoadOlder: () => void;
  /** Where the owner was in this chat; kept up to date here. */
  place?: ReadingPlace;
  /** The agent is running, so a step still without a result shows as running. */
  working?: boolean;
  /** The agent is idle, its turn over: a step still without a result never got one. */
  idle?: boolean;
  /** How many tasks the agent's own screen says run in the background, when it says. */
  screenBackground?: number | null;
  /** What the agent's own tray lists as running now, when its screen shows one. */
  screenRunning?: readonly TrayItem[] | null;
  /** The agent's kind, such as `claude`, so markers and colours match its own screen. */
  agent?: string;
  /** The computer's accent, for the owner's side of the conversation. */
  accent?: string;
  /** The terminal's last changed lines, shown dimmed under the running step. */
  liveTail?: readonly string[] | null;
  /** Sends a choice of the agent's open question as the owner's next message; whether it went. */
  onPickAnswer?: (choice: string) => Promise<boolean>;
  /**
   * The words of the waiting card up below, or null while none is: the question it shows is
   * drawn here as one line.
   */
  waitingQuestion?: string | null;
  /** A send's receipt, shown under the owner's message it is for: `receiptUnder`, its entry. */
  receipt?: ReactNode;
  receiptUnder?: string | null;
}

function Conversation({
  snapshot,
  onLoadOlder,
  place: keptPlace,
  working = false,
  idle = false,
  screenBackground = null,
  screenRunning = null,
  agent,
  accent = tokens.accents.emerald,
  liveTail = null,
  onPickAnswer,
  waitingQuestion = null,
  receipt = null,
  receiptUnder = null,
}: ConversationViewProps) {
  // Only once caught up: a reply of the owner's not yet loaded may already have answered it.
  const questionId = useMemo(
    () => (snapshot.caughtUp !== true ? null : openQuestion(snapshot.entries)),
    [snapshot.entries, snapshot.caughtUp],
  );
  const question = useMemo(
    () => ({ id: questionId, pick: onPickAnswer ?? null }),
    [questionId, onPickAnswer],
  );
  const colors = useMemo(
    () => ({
      // Names are text, so they keep AA contrast; a darker brand colour is lightened for them.
      agent: agentTextColor(agent),
      agentName: agentName(agent) ?? "Agent",
      you: readableOnBlack(accent),
    }),
    [agent, accent],
  );
  const list = useRef<FlatList<ConversationRow>>(null);
  // The same font size as Terminal, so switching views keeps the text where it was.
  const fontSize = useUiStore((s) => s.fontSize);
  const textScale = useTextScale();
  const type = useMemo(() => conversationType(fontSize, textScale), [fontSize, textScale]);
  const screenReader = useScreenReader();
  const hardwareKeyboard = useHardwareKeyboard();
  const copyButton = screenReader || hardwareKeyboard;
  const chrome = type.note;
  const [place] = useState(() => keptPlace ?? newReadingPlace());
  // Built from the rows it had before, so its work rows are the ones the owner left open. Built
  // once: where to open needs their count, and the list below shows these same rows.
  const [opened] = useState(() => {
    const built = conversationRows(snapshot.entries, place.built);
    return {
      at: openingAt(place, built.length),
      // Let go of once the list has taken them: a long chat sheds old entries as it runs.
      first: { entries: snapshot.entries, from: place.built, built } as {
        entries: typeof snapshot.entries;
        from: typeof place.built;
        built: ConversationRow[];
      } | null,
    };
  });
  const opening = opened.at;
  const [startAt] = useState(() => opening && { x: 0, y: opening.offset });
  const [trackDepth] = useState(
    () =>
      ({ viewableItems }: { viewableItems: readonly { index: number | null }[] }) => {
        place.depth = Math.max(0, ...viewableItems.map(({ index }) => (index ?? -1) + 1));
      },
  );
  const [away, setAway] = useState((opening?.offset ?? 0) > AWAY_PX);
  const [nearTop, setNearTop] = useState(false);
  // Sizes for deciding whether the oldest row is near the screen, including before any scroll.
  const size = useRef({ offset: opening?.offset ?? 0, content: 0, layout: 0 });
  const measure = (next: Partial<typeof size.current>) => {
    Object.assign(size.current, next);
    const { offset, content, layout } = size.current;
    // Load ahead: on mobile data a page takes about a second, so start two screens early and
    // keep loading while within that, rather than waiting until the owner reaches the top.
    if (layout) setNearTop(content - layout - offset < Math.max(600, layout * LOAD_AHEAD_SCREENS));
  };
  // Oldest first while built, so the last rows let a work row keep its key as older pages load.
  const builtRows = useRef<ConversationRow[] | undefined>(place.built);
  const rows = useMemo(() => {
    const first = opened.first;
    opened.first = null;
    const built =
      first && snapshot.entries === first.entries && builtRows.current === first.from
        ? first.built
        : conversationRows(snapshot.entries, builtRows.current);
    builtRows.current = built;
    place.built = built;
    return [...built].reverse();
  }, [snapshot.entries, place, opened]);
  // Every card reads the turn, so it leaves out where the list is scrolled to: crossing that
  // line mid-scroll would draw them all again.
  const turn = useMemo(() => ({ working, idle }), [working, idle]);
  useReplyAnnouncement(rows, { working, idle, away }, agentName(agent) ?? "Agent");
  // The terminal's tail goes under the newest work, even with notices after it.
  const liveKey = working ? rows.find((row) => row.kind === "work")?.key : undefined;
  const cardShows = useMemo(() => cardQuestion(rows, waitingQuestion), [rows, waitingQuestion]);
  // The agent's tray changes every second; the rows are searched only when they change.
  const background = useMemo(
    () => ({ running: runningWork(rows).reverse(), ended: endedWork(rows) }),
    [rows],
  );
  const running = useMemo(
    () => runningNow(background.running, screenRunning, background.ended),
    [background, screenRunning],
  );
  // What each step still running in the background does now, for its inline line.
  // Keyed by its text: the tray's timers change every second, and rows re-render only when an
  // activity itself does.
  const activityKey = running
    .flatMap((item) => (item.activity ? [`${item.key}\u0000${item.activity}`] : []))
    .join("\n");
  const activities = useMemo(
    () =>
      new Map(
        activityKey
          ? activityKey.split("\n").map((pair) => pair.split("\u0000", 2) as [string, string])
          : [],
      ),
    [activityKey],
  );
  // The strip's height, so the button to the latest rows sits above it rather than on it.
  const [stripHeight, setStripHeight] = useState(0);
  const recorded = useMemo(() => runningJobs(snapshot.entries), [snapshot.entries]);
  // The agent's own count, when its screen shows one, covers work its records don't name.
  const extra = Math.max(0, (screenBackground ?? 0) - Math.max(recorded, running.length));
  // Rows that arrive live, at the newest end, rise in; the first page and older pages don't.
  const [track] = useState(newArrivals);
  noteArrivals(track, rows, snapshot.entries, { now: Date.now(), away, risesFor: ARRIVAL_MS });
  const jump = useJump(
    () => {
      track.unseen = 0;
      setAway(false);
      place.offset = 0;
      list.current?.scrollToOffset({ offset: 0, animated: true });
    },
    () => {
      place.offset = 0;
      // Already there, the list says nothing of it: the place is noted here, or the list would
      // still count as near its oldest row and go on loading older pages.
      measure({ offset: 0 });
      list.current?.scrollToOffset({ offset: 0, animated: false });
    },
  );
  /** Shows or clears the button for where the list now is; at the newest rows nothing is unseen. */
  const settle = (offset: number) => {
    // From the end of a scroll too: reports on the way are spaced out, and miss its last stretch.
    place.offset = offset;
    const nowAway = offset > AWAY_PX;
    if (!nowAway) {
      // A jump isn't over on coming near: one that stops a little short is still finished.
      if (offset <= AT_NEWEST_PX) jump.end();
      track.unseen = 0;
    } else if (jump.running) return;
    setAway(nowAway);
  };
  /** Where a scroll came to rest: its reports are spaced out and can miss the last stretch. */
  const rest = (offset: number) => {
    settle(offset);
    measure({ offset });
  };
  // Where the list should be once it is tall enough, when a chat too short to scroll there grows.
  const reach = useRef<number | null>(null);
  const holdAbove = () => {
    const height = (): number => {
      // React Native's own types leave this one out.
      const scroll = list.current?.getNativeScrollRef() as
        | { getInnerViewRef(): View | null }
        | null
        | undefined;
      return scroll?.getInnerViewRef()?.getBoundingClientRect().height ?? 0;
    };
    const before = height();
    const from = place.offset;
    return () => {
      const after = height();
      const { layout } = size.current;
      if (!before || !after || Math.abs(after - before) < 1) return;
      // The offset counts from the newest row, below what changed.
      const offset = Math.max(0, Math.min(from + after - before, after - layout));
      reach.current = offset > before - layout ? offset : null;
      list.current?.scrollToOffset({ offset, animated: false });
      settle(offset);
    };
  };
  // Made once, as every row reads it: all it uses stays the same between renders.
  const [cards] = useState(() => ({ open: place.open, holdAbove }));
  // The same function from one render to the next unless a row would draw differently, so a new
  // terminal frame or a tick of the agent's tray doesn't draw every row's wrapper again.
  const renderItem = useCallback(
    ({ item }: { item: ConversationRow }) => {
      const arrived = track.at.get(item.key);
      return (
        <RiseIn rise={arrived !== undefined && Date.now() - arrived < ARRIVAL_MS}>
          <View style={COLUMN}>
            {item.kind === "work" ? <WorkRow row={item} /> : <Row row={item} live={false} />}
          </View>
          {item.kind === "user" ? <ReceiptUnder id={item.entry.id} /> : null}
        </RiseIn>
      );
    },
    [track],
  );
  const sent = useMemo(() => ({ receipt, under: receiptUnder }), [receipt, receiptUnder]);
  const canLoad = snapshot.canRequestOlder && snapshot.historyStatus === "idle";
  // The list only reports reaching the top once per content size. A cursor that arrives
  // later, or a finished page that leaves the owner at the top, must still load the next one.
  // A page that didn't come after its retries is asked for again when the owner scrolls back up
  // to it: once each time they come near the top, not for as long as they stay there.
  const canRetry = snapshot.canRequestOlder && snapshot.historyStatus === "unavailable";
  const wasNearTop = useRef(false);
  useEffect(() => {
    const arrived = nearTop && !wasNearTop.current;
    wasNearTop.current = nearTop;
    if (nearTop && (canLoad || (arrived && canRetry))) onLoadOlder();
  }, [nearTop, canLoad, canRetry, onLoadOlder]);
  return (
    <OpenCardsContext.Provider value={cards}>
      <OpenQuestionContext.Provider value={question}>
        <WaitingCardContext.Provider value={cardShows}>
          <ChatColorsContext.Provider value={colors}>
            <LiveTailContext.Provider value={liveTail}>
              <TurnContext.Provider value={turn}>
                <ConversationTypeContext.Provider value={type}>
                  <AgentStyleContext.Provider value={agentStyle(agent)}>
                    <AgentNameContext.Provider value={agentName(agent) ?? "the agent"}>
                      <CopyButtonContext.Provider value={copyButton}>
                        <RunningActivityContext.Provider value={activities}>
                          <LiveRowContext.Provider value={liveKey}>
                            <ReceiptContext.Provider value={sent}>
                              <View
                                testID="conversation-view"
                                style={{ flex: 1, backgroundColor: tokens.bg }}
                              >
                                {snapshot.notice === "skipped" ? (
                                  <LiveText style={{ ...chrome, padding: 12 }}>
                                    Some messages were skipped while catching up. Showing recent
                                    ones.
                                  </LiveText>
                                ) : null}
                                {snapshot.caughtUp === false ? (
                                  <Text
                                    accessibilityLiveRegion="polite"
                                    style={{ ...chrome, paddingHorizontal: 12, paddingVertical: 4 }}
                                  >
                                    Catching up…
                                  </Text>
                                ) : null}
                                <FlatList
                                  ref={list}
                                  data={rows}
                                  inverted
                                  keyExtractor={(row) => row.key}
                                  renderItem={renderItem}
                                  {...KEEPS_RENDERER}
                                  maintainVisibleContentPosition={{
                                    minIndexForVisible: 0,
                                    autoscrollToTopThreshold: 80,
                                  }}
                                  keyboardShouldPersistTaps="handled"
                                  onEndReachedThreshold={LOAD_AHEAD_SCREENS}
                                  onEndReached={() => {
                                    if (canLoad) onLoadOlder();
                                  }}
                                  {...(opening && {
                                    initialNumToRender: opening.draw,
                                    contentOffset: startAt ?? undefined,
                                  })}
                                  onViewableItemsChanged={trackDepth}
                                  onScroll={(event) => {
                                    const { contentOffset, contentSize, layoutMeasurement } =
                                      event.nativeEvent;
                                    settle(contentOffset.y);
                                    measure({
                                      offset: contentOffset.y,
                                      content: contentSize.height,
                                      layout: layoutMeasurement.height,
                                    });
                                  }}
                                  // The owner taking over the scroll ends a jump; where they stop decides.
                                  onScrollBeginDrag={(event) => {
                                    if (!jump.running) return;
                                    jump.end();
                                    // Caught part way: where the finger holds it is where it is,
                                    // button and count of new rows included.
                                    rest(event.nativeEvent.contentOffset.y);
                                  }}
                                  onScrollEndDrag={(event) =>
                                    rest(event.nativeEvent.contentOffset.y)
                                  }
                                  onMomentumScrollEnd={(event) => {
                                    const { y } = event.nativeEvent.contentOffset;
                                    // A jump's slide that came to rest short of the newest row.
                                    if (jump.running && y > AT_NEWEST_PX) jump.finish();
                                    else rest(y);
                                  }}
                                  onContentSizeChange={(_width, height) => {
                                    measure({ content: height });
                                    if (reach.current !== null) {
                                      list.current?.scrollToOffset({
                                        offset: reach.current,
                                        animated: false,
                                      });
                                      reach.current = null;
                                    }
                                    // Rows that arrive while the owner reads the newest ones are already seen.
                                    if (size.current.offset <= AWAY_PX) settle(size.current.offset);
                                  }}
                                  onLayout={(event) =>
                                    measure({ layout: event.nativeEvent.layout.height })
                                  }
                                  scrollEventThrottle={100}
                                  ListEmptyComponent={
                                    <Text style={{ ...chrome, padding: 16 }}>
                                      {snapshot.state === "checking"
                                        ? "Opening the chat…"
                                        : "Waiting for messages…"}
                                    </Text>
                                  }
                                  ListFooterComponent={
                                    snapshot.entries.length > 0 ? (
                                      <View
                                        style={{ ...COLUMN, padding: 16, alignItems: "center" }}
                                      >
                                        <Text style={{ ...chrome, textAlign: "center" }}>
                                          {olderMessagesText(snapshot)}
                                        </Text>
                                        {snapshot.canRequestOlder ? (
                                          <Pressable
                                            accessibilityRole="button"
                                            accessibilityLabel="Load earlier messages"
                                            onPress={onLoadOlder}
                                            style={{ minHeight: 44, justifyContent: "center" }}
                                          >
                                            <Text style={{ ...chrome, color: tokens.text }}>
                                              [load earlier messages]
                                            </Text>
                                          </Pressable>
                                        ) : null}
                                      </View>
                                    ) : null
                                  }
                                />
                                {/* At most two fifths of the chat's height: a long list scrolls inside. */}
                                <View
                                  testID="running-now-slot"
                                  style={{ ...COLUMN, maxHeight: "40%" }}
                                  onLayout={(event) =>
                                    setStripHeight(event.nativeEvent.layout.height)
                                  }
                                >
                                  <RunningNow work={running} extra={extra} />
                                </View>
                                {away ? (
                                  <Pressable
                                    accessibilityRole="button"
                                    accessibilityLabel={
                                      track.unseen > 0
                                        ? `${track.unseen} new ${track.unseen === 1 ? "message" : "messages"}, go to latest`
                                        : "Go to latest message"
                                    }
                                    onPress={jump.start}
                                    testID="latest-pill"
                                    // At the right edge, clear of the reading column's middle, and solid with
                                    // a border and shadow so it reads as a button above the rows, not part of them.
                                    style={{
                                      position: "absolute",
                                      bottom: stripHeight + 12,
                                      right: 12,
                                      backgroundColor: tokens.surface2,
                                      borderWidth: 1,
                                      borderColor: tokens.textFaint,
                                      borderRadius: 22,
                                      minWidth: 44,
                                      minHeight: 44,
                                      paddingHorizontal: track.unseen > 0 ? 14 : 0,
                                      alignItems: "center",
                                      justifyContent: "center",
                                      boxShadow: "0 2px 10px rgba(0, 0, 0, 0.9)",
                                    }}
                                  >
                                    <Text
                                      style={{ ...chrome, color: tokens.text, fontWeight: "600" }}
                                    >
                                      {track.unseen > 0 ? `↓ ${track.unseen} new` : "↓"}
                                    </Text>
                                  </Pressable>
                                ) : null}
                              </View>
                            </ReceiptContext.Provider>
                          </LiveRowContext.Provider>
                        </RunningActivityContext.Provider>
                      </CopyButtonContext.Provider>
                    </AgentNameContext.Provider>
                  </AgentStyleContext.Provider>
                </ConversationTypeContext.Provider>
              </TurnContext.Provider>
            </LiveTailContext.Provider>
          </ChatColorsContext.Provider>
        </WaitingCardContext.Provider>
      </OpenQuestionContext.Provider>
    </OpenCardsContext.Provider>
  );
}
