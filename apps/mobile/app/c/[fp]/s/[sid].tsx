import {
  CONVERSATION_FEATURE,
  type SessionChat,
  type TerminalMouseClick,
} from "@shellbell/protocol";
import * as Haptics from "expo-haptics";
import { useKeepAwake } from "expo-keep-awake";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { memo, type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BackHandler, Pressable, Text, View } from "react-native";
import {
  KeyboardAvoidingView,
  KeyboardController,
  useKeyboardState,
} from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ActivityBar } from "../../../../src/conversation/ActivityBar";
import { turnHaptic } from "../../../../src/conversation/activity";
import { readBackgroundCount } from "../../../../src/conversation/agentStatus";
import { agyTail, agyTailRows } from "../../../../src/conversation/agyTail";
import {
  ChatChecking,
  ChatNotice,
  ChatOpening,
  ChatStart,
  ChatUnavailableBanner,
} from "../../../../src/conversation/ChatPlaceholders";
import {
  ConversationView,
  conversationUnavailable,
} from "../../../../src/conversation/ConversationView";
import {
  agentRunning,
  type ChatConversationState,
  type ChatMode,
  chatMode,
  preferredMode,
  type TemporaryView,
} from "../../../../src/conversation/chat-mode";
import {
  CHAT_NOTICE_MS,
  chatComposerHold,
  chatNoneText,
  chatSwitchNotice,
} from "../../../../src/conversation/chat-status";
import type { FileOpener } from "../../../../src/conversation/LinkedText";
import { advanceTail, newTailMemory, type TailMemory } from "../../../../src/conversation/liveTail";
import { FadingLayer } from "../../../../src/conversation/motion";
import { offersChat } from "../../../../src/conversation/preopen";
import { QueuedList } from "../../../../src/conversation/QueuedList";
import { ReceiptView } from "../../../../src/conversation/ReceiptView";
import type { ReadingPlace } from "../../../../src/conversation/reading-place";
import {
  RECEIPT_LAND_GRACE_MS,
  RECEIPT_SENT_FADE_MS,
  RECEIPT_WAIT_MAX_MS,
  receiptFromOutcome,
  receiptPlace,
} from "../../../../src/conversation/receipt";
import { useChatRows } from "../../../../src/conversation/useChatRows";
import { useQuestion } from "../../../../src/conversation/useQuestion";
import { useRunningTray } from "../../../../src/conversation/useRunningTray";
import { useSecretHold } from "../../../../src/conversation/useSecretHold";
import {
  dialogMaxHeight,
  requestAbove,
  WaitingCard,
} from "../../../../src/conversation/WaitingCard";
import { agentWaiting } from "../../../../src/conversation/waiting";
import { openFile } from "../../../../src/files/open-file";
import { agentName, blockedPrompt } from "../../../../src/input/agentPrompt";
import { fireInput, INPUT_DELIVERY_UNKNOWN } from "../../../../src/input/fireInput";
import { InputBar } from "../../../../src/input/InputBar";
import { terminalInputFacts, terminalIsCurrent } from "../../../../src/input/terminalFacts";
import { returnHadShift, useHardwareKeyboard } from "../../../../src/input/useHardwareKeyboard";
import { useInputWaiting } from "../../../../src/input/useInputWaiting";
import { useScreenReader } from "../../../../src/input/useScreenReader";
import { useTerminalSend } from "../../../../src/input/useTerminalSend";
import { connectionManager, type FocusedViewLease } from "../../../../src/net/manager";
import { dismissComputerNotifications } from "../../../../src/notifications";
import { ScreenView } from "../../../../src/screen/ScreenView";
import { useLiveScreen } from "../../../../src/screen/useLiveScreen";
import { useTerminalStart } from "../../../../src/screen/useTerminalStart";
import { forgetCreated, wasCreated } from "../../../../src/sessions/created";
import { chosenModeKey, useChosenModes } from "../../../../src/store/chosen-modes";
import { useComputersStore } from "../../../../src/store/computers";
import { pendingInputHooks, useConnectionsStore } from "../../../../src/store/connections";
import { useNetworkStore } from "../../../../src/store/network";
import { TerminalControls } from "../../../../src/terminal/controls";
import type { VtSource } from "../../../../src/terminal/vt-bridge";
import type { VtStatus } from "../../../../src/terminal/XtermView";
import { tokens } from "../../../../src/theme/tokens";
import { EmptyState } from "../../../../src/ui/EmptyState";
import { HeaderButton } from "../../../../src/ui/HeaderButton";
import { SessionHeaderTitle } from "../../../../src/ui/SessionHeaderTitle";
import { SessionMenuButton } from "../../../../src/ui/SessionMenuButton";
import { StatusOverlay } from "../../../../src/ui/StatusOverlay";
import { useSplitView } from "../../../../src/ui/split-view";
import { TransportStatus } from "../../../../src/ui/TransportStatus";
import { useLasting } from "../../../../src/ui/useLasting";
import { usePauseShown } from "../../../../src/ui/usePauseShown";
import { useSteady } from "../../../../src/useSteady";
import { activeBackends, backendLabel, cursorIsInferred } from "../../../../src/util/backends";
import { connectionNotice } from "../../../../src/util/connection-state";
import { sidFromRoute } from "../../../../src/util/routes";
import { sessionStatusLine, sessionTitle } from "../../../../src/util/session-label";
import { cursorBlinks, sessionPresence, wantsReply } from "../../../../src/util/session-state";
import { transportPaused } from "../../../../src/util/transport-state";

/** The waiting card's title row, "More options" and padding, around its dialog. */
const CARD_CHROME_HEIGHT = 94;
/** Kept over the waiting card for the activity bar and a sliver of the chat. */
const ABOVE_CARD_HEIGHT = 48;

/**
 * The route's screen. Each session gets a screen of its own: when the route's computer or session
 * changes in place, as a notification tap can do, everything the screen remembered about the
 * last one starts afresh.
 */
export default function Session() {
  const { fp, sid } = useLocalSearchParams<{ fp: string; sid: string }>();
  return <SessionScreen key={JSON.stringify([fp, sidFromRoute(sid ?? "")])} />;
}

/** The input bar, left as it is while the screen around it draws for terminal output. */
const Composer = memo(InputBar);

function SessionScreen() {
  const { available: splitAvailable, split, toggle: toggleSidebar } = useSplitView();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const hardwareKeyboard = useHardwareKeyboard();
  const screenReader = useScreenReader();
  const terminalControls = useRef(new TerminalControls()).current;
  const network = useNetworkStore((s) => s.snapshot);
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const [availableHeight, setAvailableHeight] = useState<number | null>(null);
  // The waiting card's own field has the keyboard: the composer steps aside for it.
  const [cardTyping, setCardTyping] = useState(false);
  // The composer's height while it shows, taken from what the waiting card may use.
  const [composerHeight, setComposerHeight] = useState(0);
  useKeepAwake();
  const { fp, sid } = useLocalSearchParams<{ fp: string; sid: string }>();
  const router = useRouter();
  const sessionId = sidFromRoute(sid ?? "");
  const [readingMode, setReadingMode] = useState(false);
  // `null` until the owner picks a view; then their choice wins over the agent's default. This
  // copy lasts as long as the screen; a session with a terminal instance also keeps it saved.
  const [screenChosen, setScreenChosen] = useState<ChatMode | null>(null);
  /** The agent this view last saw, so a session whose agent quit keeps showing its chat. */
  const [lastAgent, setLastAgent] = useState<string | null>(null);
  /** Whether the focus effect's claim should ask for raw output; set once mouse mode is known. */
  const rawWantedRef = useRef(!readingMode);
  const [mouseOn, setMouseOn] = useState(false);
  const mousePending = useRef<symbol | null>(null);
  // Search and selection are opened from the session menu or a long press, not a toolbar.
  const [searchOpen, setSearchOpen] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const terminalSelecting = selecting && !readingMode;
  useEffect(() => {
    if (!terminalSelecting) return;
    // Android's Back leaves selection first, as it does for any text action mode.
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      setSelecting(false);
      return true;
    });
    return () => subscription.remove();
  }, [terminalSelecting]);
  const computer = useComputersStore((s) => s.computers.find((c) => c.fp === fp));
  const conn = useConnectionsStore((s) => s.byComputer[fp ?? ""]);
  const session = conn?.sessions.find((s) => s.id === sessionId);
  // A list that had to leave this session out says nothing about it, so the last one stands.
  const instanceMemory = useRef<string | undefined>(undefined);
  if (session) instanceMemory.current = session.instance;
  const instance = session
    ? session.instance
    : conn?.sessionsComplete === false
      ? instanceMemory.current
      : undefined;
  const savedChosen = useChosenModes((s) =>
    fp && instance ? (s.entries[chosenModeKey(fp, sessionId, instance)] ?? null) : null,
  );
  const chosen = savedChosen ?? screenChosen;
  const choose = (mode: ChatMode) => {
    setScreenChosen(mode);
    if (fp && instance) useChosenModes.getState().choose(fp, sessionId, instance, mode);
  };
  // An automatic session follows its agent; one that quits leaves the last agent's view showing.
  const currentAgentKind = session?.agent?.kind;
  useEffect(() => {
    if (currentAgentKind && lastAgent !== currentAgentKind) setLastAgent(currentAgentKind);
  }, [currentAgentKind, lastAgent]);
  // The computer's chat status. A list that had to leave this session out says nothing about
  // it, so the last status stands until a complete list does.
  const chatMemory = useRef<SessionChat | undefined>(undefined);
  if (session) chatMemory.current = session.chat;
  const chat = session
    ? session.chat
    : conn?.sessionsComplete === false
      ? chatMemory.current
      : undefined;
  /** The chat the session list says is current; a hint for what to open, never for input. */
  const chatId = chat?.state === "found" ? chat.id : undefined;
  const agentKind = currentAgentKind ?? chat?.agent ?? lastAgent ?? undefined;
  /**
   * The agent running in the session now. A list that had to leave the session out keeps the
   * last one; otherwise a session without `agent`, or whose chat says it exited, runs none.
   */
  const runningAgent = session
    ? currentAgentKind
    : conn?.sessionsComplete === false
      ? (lastAgent ?? undefined)
      : undefined;
  const running = agentRunning(runningAgent, chat);
  // Whether this run of the agent has had a chat here: clearing it then doesn't leave Chat.
  const run = running ? JSON.stringify([instance, runningAgent]) : null;
  const chattedIn = useRef<string | null>(null);
  if (chattedIn.current !== run) chattedIn.current = null;
  if (chat?.state === "found") chattedIn.current = run;
  const chatted = run !== null && chattedIn.current === run;
  /** Whether to hold the conversation subscription; kept while chat is briefly off or hidden. */
  const conversationWanted = preferredMode(chosen, runningAgent, chat, chatted) === "chat";
  const conversationWantedRef = useRef(conversationWanted);
  conversationWantedRef.current = conversationWanted;
  const mouseSupported =
    activeBackends(conn?.hello).find((backend) => backend.name === session?.backend)?.capabilities
      .mouseClick === true;
  const paused = transportPaused(conn);
  const inputReady = !paused;
  // Input stops at once with the route; only what the screen shows waits out a short reconnect.
  const dimmed = usePauseShown(fp ?? "");
  const terminalSupported =
    activeBackends(conn?.hello).find((backend) => backend.name === session?.backend)?.capabilities
      .terminalInput === true;
  const pasteSupported =
    activeBackends(conn?.hello).find((backend) => backend.name === session?.backend)?.capabilities
      .terminalPaste === true;
  const toast = (message: string) =>
    useConnectionsStore.getState().patch(fp ?? "", () => ({ toast: message }));
  // Secret input lives in the composer; the screen readers here must know when it is open.
  const [secretActive, setSecretActive] = useState(false);
  const mouseMode = mouseSupported && !dimmed && !readingMode && mouseOn;
  useEffect(() => {
    if (dimmed || !mouseSupported) setMouseOn(false);
  }, [dimmed, mouseSupported]);
  const sendMouse = (click: TerminalMouseClick) => {
    const c = connectionManager.get(fp ?? "");
    if (!mouseMode || !inputReady || !c?.online || mousePending.current) return;
    const token = Symbol("mouse input");
    mousePending.current = token;
    const reqId = c.newReqId();
    void fireInput(
      c,
      { type: "input.mouse", reqId, sessionId, ...click },
      pendingInputHooks(fp ?? "", sessionId),
    ).finally(() => {
      if (mousePending.current === token) mousePending.current = null;
    });
  };
  const accentKey = (computer?.accent ?? "emerald") as keyof typeof tokens.accents;
  const accent = tokens.accents[accentKey] ?? tokens.accents.emerald;
  const lease = useRef<FocusedViewLease | null>(null);
  /** The session is the screen on top, so a haptic is for something the owner is looking at. */
  const onScreen = useRef(false);
  /** Times this screen came back into view, so a physical keyboard types into it again. */
  const [returns, setReturns] = useState(0);
  const shownBefore = useRef(false);
  /**
   * Another screen covers this one, which stays mounted. Its rows live on only in the
   * conversation cache, so they expire after two minutes and on a memory warning.
   */
  const covered = useRef(false);
  const letTerminalGoNow = useRef(() => {});
  const releaseRows = useRef(() => {});
  const placeNow = useRef<() => ReadingPlace | null>(() => null);

  useFocusEffect(
    useCallback(() => {
      onScreen.current = true;
      if (shownBefore.current) setReturns((n) => n + 1);
      shownBefore.current = true;
      covered.current = false;
      const claimed = connectionManager.claimView(fp ?? "", sessionId, {
        conversation: conversationWantedRef.current,
        raw: rawWantedRef.current,
      });
      claimed.setRawStream(rawWantedRef.current);
      claimed.readPlace(() => placeNow.current());
      lease.current = claimed;
      useConnectionsStore.getState().patch(fp ?? "", (x) => ({
        unread: { ...x.unread, [sessionId]: 0 },
      }));
      // Spec §6: if you are looking at it, it is not waiting for you. A failure here must never
      // break the screen — a stale notification is a nuisance, a crashed render is a bug.
      if (fp) void dismissComputerNotifications(fp, sessionId).catch(() => undefined);
      return () => {
        onScreen.current = false;
        covered.current = true;
        releaseRows.current();
        if (lease.current === claimed) lease.current = null;
        claimed.release();
        // Its terminal goes with the view: come back to under Chat, none is started out of sight.
        letTerminalGoNow.current();
        // The composer or terminal may still hold the keyboard; leaving it open behind a popped
        // screen leaves the rest of the app sized for a keyboard that is no longer there.
        void KeyboardController.dismiss();
      };
    }, [fp, sessionId]),
  );

  const stream = conn?.boundedView?.sessionId === sessionId ? conn.boundedView.snapshot : undefined;
  const conversation =
    conn?.conversationView?.sessionId === sessionId ? conn.conversationView : undefined;
  // The session left the computer's `sessions` list but a cached stream remains: it ended, and
  // the app must stop offering input for it (R59 ruling 1). The second disjunct only applies
  // while genuinely online (M7): otherwise a cold deep-link/notification tap into a session the
  // app has never fetched (`sessions` not loaded yet, or mid-reconnect) would render "Session
  // ended." for a session that may well still be running.
  const listed = conn?.sessionsListed === true && conn.sessionsComplete !== false;
  const named = useRef(false);
  if (session) named.current = true;
  const { gone, ended } = sessionPresence({
    inList: session !== undefined,
    named: named.current,
    listed,
    online: conn?.status === "online",
    shown: stream !== undefined,
    outputEnded: stream?.output?.state === "ended",
  });
  const chatOffered = offersChat(conn?.hello);
  const temporaryView: TemporaryView | null = selecting
    ? "selection"
    : searchOpen
      ? "search"
      : readingMode
        ? "reading"
        : mouseMode
          ? "mouse"
          : null;
  // A closed subscription is about to be replaced, so Chat keeps opening rather than flipping.
  const snapshotState = conversation?.snapshot.state;
  const heldChat = conversation?.snapshot.heldChat ?? undefined;
  const conversationState: ChatConversationState | undefined =
    snapshotState === "ended"
      ? undefined
      : // Rows kept through a reconnect show only while the session still names their chat.
        heldChat !== undefined && chatId !== undefined && heldChat !== chatId
        ? "checking"
        : snapshotState;
  const { mode, shows } = chatMode({
    chosen,
    agentKind: runningAgent,
    chatOffered,
    temporaryView,
    conversationState,
    ended,
    chatted,
    ...(chat ? { chat } : {}),
  });
  const showConversation = shows !== "terminal";
  // The terminal itself, a web view with the raw stream behind it, starts when it is first
  // looked at and stays from then on, so going back and forth is instant. A session that stays
  // in Chat never starts one: on a phone short of memory it is the first thing the system stops,
  // and it can take the app with it.
  // Not before the computer has said what runs in the session: until then Chat can't be told
  // from Terminal, and a chat opened from a notification would start one for nothing.
  // The list it comes in follows the computer's hello, so what the computer offers is known too.
  // Made from this phone a moment ago, as this screen opened: for as long as it stays open. Come
  // back to later, the session may be an agent's, and goes by the list like any other.
  const [made] = useState(() => wasCreated(fp ?? "", sessionId));
  useEffect(() => () => forgetCreated(fp ?? "", sessionId), [fp, sessionId]);
  const sessionKnown = session !== undefined || listed || made;
  // One just made isn't in the list yet and has shown nothing: it is a terminal, and is asked
  // for as one from the start.
  const terminalNow =
    !gone &&
    !showConversation &&
    !readingMode &&
    (sessionKnown || chosen === "terminal" || temporaryView !== null);
  const { kept: terminalMounted, letGo: letTerminalGo } = useTerminalStart(
    sessionId,
    terminalNow,
    // Reading view and an ended session take the terminal down themselves.
    readingMode || ended,
  );
  letTerminalGoNow.current = letTerminalGo;
  // The agent exited while Chat showed it: the session is a terminal again, and says why once.
  // Compared between committed renders, so a render React throws away can't lose the notice.
  const inChatWithAgent =
    running && preferredMode(chosen, runningAgent, chat, chatted) === "chat" && chatOffered;
  const exitWatch = useRef(false);
  const exitedAgent = agentKind;
  useEffect(() => {
    const was = exitWatch.current;
    exitWatch.current = inChatWithAgent;
    if (was && !running && !ended)
      useConnectionsStore.getState().patch(fp ?? "", () => ({
        toast: `${agentName(exitedAgent) ?? "The agent"} exited`,
      }));
  }, [inChatWithAgent, running, ended, exitedAgent, fp]);
  const {
    chatRows,
    listKey,
    place,
    liveEntries,
    streamChat,
    staleRows,
    notStarted,
    conversationShown,
    dimmed: rowsDimmed,
    release,
  } = useChatRows({
    fp,
    sessionId,
    conversation,
    chat,
    agentKind,
    chatOffered,
    conversationState,
    shows,
    covered,
  });
  placeNow.current = () => place.current?.value ?? null;
  releaseRows.current = () => {
    release();
    keptList.current = null;
  };
  /**
   * Input from Chat names the chat of the rows on screen, and only while the session list
   * agrees. A computer that tracks chats but whose stream hasn't named one yet gets no input.
   */
  // A new agent's first message names the session's start id: there is no stream to name one.
  // Once its conversation is found, input goes back to naming the stream's own chat.
  const inputChat = notStarted
    ? chat?.id
    : chat?.state === "found" && !staleRows
      ? streamChat
      : undefined;
  const { receipt, setReceipt, sendInput, typeDraft, submitLine } = useTerminalSend({
    fp: fp ?? "",
    sessionId,
    ready: inputReady,
    terminalSupported,
    pasteSupported,
    agent: agentKind,
    chat: showConversation
      ? {
          id: inputChat,
          snapshot: conversation?.snapshot,
          busy: session?.state === "running",
        }
      : null,
    toast,
  });
  // A first message to a new agent: until its conversation's first page arrives, Chat stays an
  // empty chat rather than flashing "Opening…", and the receipt holds the message meanwhile.
  const fromStart = useRef({ on: false });
  if (notStarted) fromStart.current.on = true;
  else if (liveEntries > 0 || !(chat?.state === "found" || chat?.state === "finding"))
    fromStart.current.on = false;
  const awaitingFirstPage = fromStart.current.on && liveEntries === 0;
  // "Sent" fades 5 s after the computer confirmed it. Only a different send's confirmation
  // restarts the five seconds, never a re-render or the same confirmation settling again.
  // A new agent's first message stays on its receipt until the first page shows it.
  // A message the agent queued gets its "Sent" once it lands in the chat, under it, never under
  // an older message meanwhile; a busy agent's, after a short wait for it to show either way.
  const confirmedId = receipt?.state === "sent" ? receipt.id : null;
  const [graceOver, setGraceOver] = useState<string | null>(null);
  const [waitOver, setWaitOver] = useState<string | null>(null);
  useEffect(() => {
    if (confirmedId === null) return;
    const grace = setTimeout(() => setGraceOver(confirmedId), RECEIPT_LAND_GRACE_MS);
    const most = setTimeout(() => setWaitOver(confirmedId), RECEIPT_WAIT_MAX_MS);
    return () => {
      clearTimeout(grace);
      clearTimeout(most);
    };
  }, [confirmedId]);
  // A new agent's first message shows only on its receipt until the first page arrives.
  const receiptAt = awaitingFirstPage
    ? { held: false, under: null }
    : receiptPlace(receipt, {
        queued: conversation?.snapshot.queued,
        entries: conversation?.snapshot.entries ?? [],
        graceOver: graceOver !== null && graceOver === confirmedId,
        waitOver: waitOver !== null && waitOver === confirmedId,
      });
  const receiptWaits = receiptAt.held;
  // Under its own message once it is in the chat, even with newer ones after it or the owner
  // scrolled up to older ones.
  const receiptUnder = conversationShown ? receiptAt.under : null;
  // Kept while the receipt stays the same, so the conversation showing it isn't drawn again for
  // every terminal frame.
  const receiptView = useMemo(
    () =>
      receipt && !receiptWaits ? (
        <ReceiptView key={receipt.id} receipt={receipt} onDismiss={() => setReceipt(null)} />
      ) : null,
    [receipt, receiptWaits, setReceipt],
  );
  // A first message's receipt fades once the first page shows it, or after the longest wait.
  const sentId =
    receipt?.state === "sent" && (!awaitingFirstPage || waitOver === confirmedId) && !receiptWaits
      ? receipt.id
      : null;
  useEffect(() => {
    if (sentId === null) return;
    const timer = setTimeout(
      () =>
        setReceipt((current) =>
          current?.id === sentId && current.state === "sent" ? null : current,
        ),
      RECEIPT_SENT_FADE_MS,
    );
    return () => clearTimeout(timer);
  }, [sentId, setReceipt]);
  const keptList = useRef<{
    sessionId: string;
    chat: string | undefined;
    element: ReactElement;
  } | null>(null);
  // A different chat replaces the old rows; the notice says why the screen changed.
  const seenChat = useRef<{ id: string; agent?: string } | null>(null);
  const [switchNotice, setSwitchNotice] = useState<{ text: string } | null>(null);
  const chatAgent = chat?.agent;
  useEffect(() => {
    if (chatId === undefined) return;
    const seen = seenChat.current;
    if (seen && seen.id !== chatId)
      setSwitchNotice({
        text: chatSwitchNotice(seen, chatAgent ? { agent: chatAgent } : {}),
      });
    seenChat.current = { id: chatId, ...(chatAgent && { agent: chatAgent }) };
  }, [chatId, chatAgent]);
  const notice = chatOffered && conversationState !== "disabled" ? switchNotice : null;
  // It goes once it has been on screen long enough to read, not while the terminal hides it.
  const noticeShown = showConversation ? notice : null;
  useEffect(() => {
    if (!noticeShown) return;
    const timer = setTimeout(() => setSwitchNotice(null), CHAT_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [noticeShown]);
  useEffect(() => {
    if (showConversation) terminalControls.command({ type: "blur" });
  }, [showConversation, terminalControls]);
  useEffect(() => {
    lease.current?.setConversation(conversationWanted);
  }, [conversationWanted]);
  // Raw streams: the terminal itself says whether a full-screen program runs and what the
  // cursor row reads; snapshots carry both in the session list and the screen.
  const [vtContext, setVtContext] = useState<{ log: VtSource; status: VtStatus } | null>(null);
  const vtStatus = stream?.vt?.log === vtContext?.log ? (vtContext?.status ?? null) : null;
  const raw = stream?.vt !== undefined;
  useEffect(() => {
    if (!raw) setVtContext(null);
  }, [raw]);
  // Reading view lays out snapshot rows, and mouse clicks are checked against them, so either
  // asks the computer for snapshots while it is on. So does Chat until the terminal is first
  // looked at: it reads the snapshots, and no terminal is drawn out of sight for it.
  const rawWanted = terminalMounted && !readingMode && !mouseMode;
  rawWantedRef.current = rawWanted;
  useEffect(() => {
    lease.current?.setRawStream(rawWanted);
  }, [rawWanted]);
  const fallbackScreen =
    conn?.boundedView?.sessionId === sessionId ? conn.boundedView.fallbackScreen : undefined;
  const secretHint = useRef(false);
  const facts = terminalInputFacts(
    session?.backend ?? "",
    stream,
    vtStatus,
    stream?.screen ?? fallbackScreen,
    session?.alternateScreen,
    secretHint.current,
  );
  secretHint.current = facts.secret;
  // The screen under Chat, and its rows as text for the agent's status line; read on the phone only.
  const { screen: liveScreen, rows: screenRows } = useLiveScreen(
    vtStatus,
    stream?.screen,
    fallbackScreen,
  );
  const current = terminalIsCurrent(stream, vtStatus);
  /** All there is to read was kept from before the terminal, now starting, has read its screen. */
  const keptOnly = raw && vtStatus === null && !current && !paused;
  /** Only Chat stops for an answer; the terminal is where it is given. */
  const waitingSeen =
    showConversation && agentKind
      ? agentWaiting({
          sessionState: session?.state,
          // Rows kept while the terminal is paused prove nothing once the connection is back.
          // Nor do rows kept from before the terminal started, but a question in them is reason
          // to ask the computer, which the card then goes by.
          prompt: liveScreen && (current || paused || keptOnly) ? blockedPrompt(liveScreen) : null,
          secret: facts.secret,
        })
      : null;
  // The terminal's latest changed lines, for the running step's live tail. Hidden while a
  // password prompt is on screen; its identity holds while nothing changes, so idle Chat is still.
  const tailMemory = useRef<TailMemory | null>(null);
  tailMemory.current ??= newTailMemory();
  const working = session?.state === "running";
  // The step now running: the newest entry, while it is a call still waiting for its result.
  const newestEntry = conversation?.snapshot.entries.at(-1);
  const runningStep = newestEntry?.kind === "tool-call" ? newestEntry.id : null;
  const turnFinished =
    runningStep === null && (session?.state === "finished" || session?.state === "editing");
  const secretHold = useSecretHold(runningStep, turnFinished);
  /**
   * Nothing read from the screen while a password prompt shows, Secret input is open, or a
   * secret sent in this step may still echo: a long secret's echo can wrap past any prompt row
   * the filters know, and arrive late.
   */
  const privateScreen = facts.secret || secretActive || secretHold.held;
  // Antigravity's spinner and key hints aren't output, and its tool rows redraw as they go.
  const agy = agentKind === "agy";
  const rawTail = advanceTail(tailMemory.current, {
    rows: screenRows,
    private: privateScreen,
    working,
    step: runningStep,
    display: agy ? agyTailRows : undefined,
    claude: agentKind === "claude",
  });
  const tail = useMemo(() => (agy ? agyTail(rawTail) : rawTail), [agy, rawTail]);
  const liveTail = showConversation && working && !privateScreen && tail.length ? tail : null;
  const screenRunning = useRunningTray(
    agentKind,
    showConversation && !privateScreen ? screenRows : null,
  );
  const question = useQuestion({
    fp: fp ?? "",
    sessionId,
    agent: agentKind,
    shown: showConversation && !ended,
    waiting: waitingSeen,
    unsure: keptOnly && session?.state !== "blocked",
    screen: liveScreen,
    fresh: current,
    hidden: privateScreen,
    chat: inputChat,
    listedChat: chat?.state === "none" ? null : chatId,
    connected: inputReady,
    pauseShown: dimmed,
    toast,
  });
  const { waiting, dialog } = question;
  // A light tap when the agent finishes its turn or starts waiting for you, in Chat on screen.
  const waitingNow = waiting !== null;
  const turn = useRef<{ working: boolean; waiting: boolean } | null>(null);
  useEffect(() => {
    const before = turn.current;
    const after = { working, waiting: waitingNow };
    turn.current = after;
    if (before && onScreen.current && showConversation && turnHaptic(before, after))
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
  }, [working, waitingNow, showConversation]);
  const composerHold = chatComposerHold({
    shows,
    chat,
    waiting: waiting !== null,
    dimmed: rowsDimmed || (chat?.state === "found" && !inputChat),
    paused: dimmed,
    agent: agentKind,
  });
  // The card takes the answer, so a composer held shut under it would only take its room. A
  // password prompt keeps the composer: that is where the password goes.
  const composerHidden =
    showConversation &&
    waiting !== null &&
    (cardTyping || (composerHold !== null && !facts.secret && !secretActive));
  // Codex's questions that don't wait: a tapped choice is sent as the next message. Whether it
  // went, so a refused choice can be tapped again.
  const pickRef = useRef<(choice: string) => Promise<boolean>>(async () => false);
  pickRef.current = async (choice: string) => {
    const c = connectionManager.get(fp ?? "");
    if (!c) return false;
    const result = await submitLine(choice, c.newReqId());
    // Not sure it arrived: never offered again, as a second tap could answer twice.
    return result === true || result === INPUT_DELIVERY_UNKNOWN;
  };
  const pickAnswer = useCallback((choice: string) => pickRef.current(choice), []);
  const sendEscape = () => {
    // Esc on a dialog Chat can read cancels only that dialog.
    if (dialog) {
      question.answer({ kind: "esc" });
      return;
    }
    const c = connectionManager.get(fp ?? "");
    if (!inputReady || !c?.online) {
      toast("Not sent: your computer isn’t connected.");
      return;
    }
    void fireInput(
      c,
      { type: "input.key", reqId: c.newReqId(), sessionId, key: "esc" },
      pendingInputHooks(fp ?? "", sessionId),
    ).then((outcome) => {
      const result = receiptFromOutcome("", outcome, agentKind);
      if (result.state === "refused") toast(result.text);
    });
  };
  const outputRetrying =
    conn?.boundedView?.sessionId === sessionId && conn.boundedView.retrying === true;
  const focusedLease = lease.current;
  const viewRevision = focusedLease?.revision() ?? null;
  const conversationRevision = focusedLease?.conversationRevision() ?? null;
  const loadOlderConversation = useCallback(() => {
    focusedLease?.requestOlderConversation(conversationRevision);
  }, [focusedLease, conversationRevision]);
  const loadOlder = useCallback(() => {
    focusedLease?.requestOlder(viewRevision);
  }, [focusedLease, viewRevision]);

  const backend = session ? backendLabel(session.backend, conn?.hello?.backendCatalog) : "";
  const name = session ? sessionTitle(session) : "Session";
  const inputWaiting = useInputWaiting(fp ?? "", sessionId);
  const sourceLabel = conn?.quiet
    ? "Not answering"
    : inputWaiting && !showConversation
      ? // Chat says it on the message itself.
        "Waiting for your computer"
      : showConversation
        ? shows !== "conversation"
          ? "Chat"
          : conversation?.snapshot.caughtUp === false
            ? "Catching up"
            : "Chat"
        : stream?.output
          ? { live: "Live", "catching-up": "Catching up", paused: "Paused", ended: "Ended" }[
              stream.output.state
            ]
          : undefined;
  const statusLine =
    [
      sourceLabel,
      // A few plain words; the banner or card in Chat says the rest.
      mode === "chat" && shows === "unavailable-banner"
        ? "Chat unavailable"
        : session
          ? // A recognised question on screen is waiting, whatever the last state event said.
            sessionStatusLine(waiting ? { ...session, state: "blocked" } : session, backend)
          : undefined,
    ]
      .filter(Boolean)
      .join(" · ") || undefined;
  /** Chat from the menu or the header: leaves any temporary view and records the pick. */
  const showChat = () => {
    if (mode === "chat" && conversation?.snapshot.state === "unavailable")
      focusedLease?.refreshConversation(conversationRevision);
    setReadingMode(false);
    setMouseOn(false);
    setSearchOpen(false);
    setSelecting(false);
    choose("chat");
  };
  /** The computer's list, also for a session opened straight from the home screen. */
  const toSessions = () => router.dismissTo(`/c/${fp}`);
  const rowsChecking = chatRows?.from === "dimmed";
  const checkingLasts = useLasting(rowsChecking);
  // Rows of a chat the session has left fade at once.
  const rowsFaded = checkingLasts || (rowsChecking && staleRows);
  // Files the agent names open in the viewer; relative ones only where the session's folder is known.
  const routerRef = useRef(router);
  routerRef.current = router;
  const fileLinks = useMemo<FileOpener>(
    () => ({
      relative: !!session?.cwd,
      open: (target) => openFile(routerRef.current, fp ?? "", sessionId, target),
    }),
    [session?.cwd, fp, sessionId],
  );
  const overlay = connectionNotice(conn, network, computer?.name);

  // One list for live, dimmed and read-only rows alike, so a reconnect never moves the owner from
  // what they were reading.
  const shownList =
    showConversation && shows !== "start" && chatRows ? (
      <View
        testID={chatRows.from === "dimmed" ? "chat-dimmed" : undefined}
        style={{ flex: 1, opacity: rowsFaded && staleRows ? 0.5 : rowsFaded || dimmed ? 0.7 : 1 }}
      >
        <ConversationView
          key={listKey}
          snapshot={chatRows.snapshot}
          onLoadOlder={loadOlderConversation}
          place={place.current?.value}
          accent={accent}
          files={fileLinks}
          agent={chatRows.agent}
          {...(chatRows.from === "live"
            ? {
                working: session?.state === "running",
                idle: session?.state === "finished" || session?.state === "editing",
                screenBackground:
                  screenRows && !privateScreen ? readBackgroundCount(agentKind, screenRows) : null,
                screenRunning,
                liveTail,
                onPickAnswer: composerHold === null ? pickAnswer : undefined,
                waitingQuestion: waiting
                  ? [waiting.question, ...(dialog?.body ?? [])].filter(Boolean).join("\n")
                  : null,
                receipt: receiptUnder !== null ? receiptView : null,
                receiptUnder,
              }
            : {})}
        />
      </View>
    ) : null;
  // Under Terminal the list stays as it was, hidden: the same element, so it costs no renders,
  // and coming back finds the same place with the same cards open.
  if (showConversation)
    keptList.current = shownList && { sessionId, chat: chatRows?.chat, element: shownList };
  else if (
    ended ||
    !running ||
    !chatOffered ||
    conversationState === "disabled" ||
    chat?.state === "none" ||
    keptList.current?.sessionId !== sessionId ||
    (chatId !== undefined && keptList.current.chat !== chatId)
  )
    keptList.current = null;
  const chatList = shownList ?? (showConversation ? null : keptList.current?.element);

  // The bar below is drawn again only when something it shows changes: not for each piece of
  // terminal output, which draws this screen again many times a second.
  const barSubmit = useSteady(submitLine);
  const barInput = useSteady(terminalSupported ? (data: string) => sendInput(data) : undefined);
  const barDraft = useSteady(terminalSupported ? typeDraft : undefined);
  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      // Fabric can report an all-zero native frame during mount. Navigation's
      // measured header height stays valid and updates for rotation/safe areas.
      behavior="padding"
      keyboardVerticalOffset={headerHeight}
    >
      <View
        onLayout={({ nativeEvent: { layout } }) => {
          if (Number.isFinite(layout.height) && layout.height > 0)
            setAvailableHeight(layout.height);
        }}
        style={{
          flex: 1,
          backgroundColor: tokens.bg,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        }}
      >
        <Stack.Screen
          options={
            terminalSelecting
              ? {
                  // A contextual bar, like Android's text action mode, replaces the header.
                  title: name,
                  headerBackVisible: false,
                  gestureEnabled: false,
                  headerLeft: () => (
                    <HeaderButton
                      icon="close"
                      label="Done selecting"
                      onPress={() => setSelecting(false)}
                    />
                  ),
                  headerTitle: () => (
                    <Text style={{ color: tokens.text, fontSize: 17, fontWeight: "600" }}>
                      Select text
                    </Text>
                  ),
                  headerRight: () => (
                    <View style={{ flexDirection: "row", alignItems: "center" }}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Select all loaded terminal text"
                        onPress={() => terminalControls.command({ type: "select-all" })}
                        hitSlop={4}
                        style={({ pressed }) => ({
                          minHeight: 44,
                          paddingHorizontal: 10,
                          justifyContent: "center",
                          opacity: pressed ? 0.6 : 1,
                        })}
                      >
                        <Text style={{ color: tokens.text, fontSize: 15 }}>Select all</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Copy terminal selection"
                        onPress={() => terminalControls.command({ type: "copy", format: "text" })}
                        hitSlop={4}
                        style={({ pressed }) => ({
                          minHeight: 44,
                          paddingHorizontal: 10,
                          justifyContent: "center",
                          opacity: pressed ? 0.6 : 1,
                        })}
                      >
                        <Text
                          style={{
                            color: hasSelection ? accent : tokens.text,
                            fontSize: 15,
                            fontWeight: "600",
                          }}
                        >
                          Copy
                        </Text>
                      </Pressable>
                    </View>
                  ),
                }
              : {
                  title: name,
                  // Beside the list there is nowhere to go back to.
                  headerBackVisible: !splitAvailable,
                  gestureEnabled: !split,
                  headerLeft: splitAvailable
                    ? () => (
                        <View style={{ flexDirection: "row" }}>
                          {split ? null : (
                            <HeaderButton
                              icon="left"
                              label="Back to sessions"
                              onPress={toSessions}
                            />
                          )}
                          <HeaderButton
                            icon="sidebar"
                            label={split ? "Hide sessions" : "Show sessions"}
                            onPress={toggleSidebar}
                          />
                        </View>
                      )
                    : undefined,
                  headerTitle: () => (
                    // Switching beside the list reuses this header; nothing of the last session's stays.
                    <SessionHeaderTitle
                      key={`title:${sessionId}`}
                      fp={fp ?? ""}
                      title={name}
                      subtitle={
                        readingMode
                          ? [statusLine, "Reading"].filter(Boolean).join(" · ")
                          : statusLine
                      }
                    />
                  ),
                  headerBackTitle: session ? backend : undefined,
                  headerRight: () => (
                    <SessionMenuButton
                      key={`menu:${sessionId}`}
                      fp={fp ?? ""}
                      sessionId={sessionId}
                      view={{
                        reading: readingMode,
                        conversation: conn?.hello?.features?.includes(CONVERSATION_FEATURE)
                          ? {
                              active: showConversation,
                              // Chat needs a running agent to talk to.
                              available:
                                conn.hello.conversationEnabled === true && !ended && running,
                              onConversation: showChat,
                              // From Reading view too, which stands in the terminal's place.
                              onTerminal: () => {
                                setReadingMode(false);
                                choose("terminal");
                              },
                            }
                          : undefined,
                        onToggleReading: () => {
                          setMouseOn(false);
                          setSearchOpen(false);
                          setSelecting(false);
                          setReadingMode((current) => !current);
                        },
                        // Search and selection show the terminal while open, then return.
                        onSearch: readingMode || ended ? undefined : () => setSearchOpen(true),
                        onSelectText: ended ? undefined : () => setSelecting(true),
                        mouse: mouseSupported
                          ? {
                              enabled: mouseMode,
                              available: inputReady,
                              onToggle: () => {
                                setReadingMode(false);
                                setMouseOn(!mouseMode);
                              },
                            }
                          : undefined,
                        // Agent sessions only: a plain shell has no chat to switch to.
                        modeToggle:
                          chatOffered && running && !ended
                            ? {
                                chat: showConversation,
                                onToggle: () =>
                                  showConversation ? choose("terminal") : showChat(),
                              }
                            : undefined,
                      }}
                    />
                  ),
                }
          }
        />
        {keyboardVisible || !dimmed ? null : <TransportStatus fp={fp ?? ""} pausedOnly />}
        {mouseMode && !keyboardVisible ? (
          <Text
            accessibilityRole="text"
            accessibilityLiveRegion="polite"
            style={{
              color: tokens.textMuted,
              fontSize: 12,
              paddingHorizontal: 12,
              paddingVertical: 4,
            }}
          >
            Mouse on · tap a live terminal cell to click. Drag to scroll history.
          </Text>
        ) : null}
        <View style={{ flex: 1 }}>
          <View
            testID="terminal-layer"
            pointerEvents={showConversation ? "none" : "auto"}
            accessibilityElementsHidden={showConversation}
            importantForAccessibility={showConversation ? "no-hide-descendants" : "auto"}
            style={{ flex: 1, opacity: showConversation ? 0 : 1 }}
          >
            {ended ? (
              <EmptyState text="Session ended." action={{ label: "Back", onPress: toSessions }} />
            ) : !stream || !(terminalMounted || readingMode) ? (
              // Under Chat there is nothing to wait for: the terminal starts when it is shown.
              showConversation ? null : (
                <EmptyState text="Waiting for output…" />
              )
            ) : (
              <ScreenView
                hideToolbar={keyboardVisible}
                terminalControls={terminalControls}
                inputReady={inputReady && terminalSupported && !readingMode && !showConversation}
                hardwareKeyboard={hardwareKeyboard}
                screenReader={screenReader}
                covered={showConversation}
                rawWanted={rawWanted}
                onStoppedCovered={() => {
                  // Let go of until it is looked at again; Chat reads snapshots meanwhile.
                  setVtContext(null);
                  letTerminalGo();
                }}
                onInput={(data) => sendInput(data)}
                onPaste={
                  pasteSupported ? (text, submit) => sendInput(text, true, submit) : undefined
                }
                readingMode={readingMode}
                mouseMode={mouseMode}
                onMouseClick={sendMouse}
                onVtStatus={(status) => {
                  if (stream.vt) setVtContext({ log: stream.vt.log, status });
                }}
                onVtError={(source, reason) => {
                  // What it last drew is no longer the terminal's screen, for Chat's card either.
                  setVtContext(null);
                  focusedLease?.rendererError(source, reason, viewRevision);
                }}
                onVtReady={(source) => focusedLease?.rendererReady(source, viewRevision)}
                stream={stream}
                fallbackScreen={fallbackScreen}
                accent={accent}
                blinking={cursorBlinks(session?.state ?? "unknown")}
                inferredCursor={cursorIsInferred(session?.backend ?? "")}
                onLoadOlder={loadOlder}
                onSkipOversized={() => focusedLease?.skipOversized(viewRevision)}
                onRefreshHistory={() => focusedLease?.refreshHistory(viewRevision)}
                onRetryOutput={() => focusedLease?.retryOutput(viewRevision)}
                outputRetrying={outputRetrying}
                onProtectHistory={(key) => focusedLease?.protectHistory(key, viewRevision)}
                searchOpen={searchOpen && !readingMode}
                onSearchOpenChange={setSearchOpen}
                selecting={selecting}
                onSelectingChange={setSelecting}
                onSelectionChange={setHasSelection}
                onCopied={() => setSelecting(false)}
              />
            )}
          </View>
          {showConversation || chatList ? (
            // Chat and Terminal cross-fade: Chat fades in over the terminal and out to reveal it.
            <FadingLayer
              testID="chat-layer"
              shown={showConversation}
              style={{ position: "absolute", inset: 0, backgroundColor: tokens.bg }}
            >
              <View style={{ flex: 1 }}>
                {noticeShown ? <ChatNotice text={noticeShown.text} /> : null}
                {shows === "unavailable-banner" ? (
                  <ChatUnavailableBanner
                    text={
                      chat?.state === "none"
                        ? chatNoneText(chat.reason, agentKind)
                        : conversation
                          ? (conversationUnavailable(conversation.snapshot, agentKind) ?? undefined)
                          : undefined
                    }
                    onShowTerminal={() => choose("terminal")}
                  />
                ) : null}
                {/* While the connection is paused, the banner above already says why. */}
                {showConversation && rowsFaded && !dimmed ? <ChatChecking /> : null}
                {chatList ? (
                  chatList
                ) : shows === "start" ? (
                  <ChatStart agent={agentKind} />
                ) : shows === "unavailable-banner" ? null : awaitingFirstPage ? (
                  <ChatStart agent={agentKind} quiet={!notStarted} />
                ) : (
                  <ChatOpening agent={agentKind} />
                )}
              </View>
              {showConversation && receiptUnder === null ? receiptView : null}
              {showConversation && agentKind ? (
                <ActivityBar
                  agentKind={agentKind}
                  sessionState={session?.state}
                  stateSince={session?.stateSince}
                  activeAt={session?.activeAt}
                  screenRows={screenRows}
                  waiting={waiting !== null}
                  secret={privateScreen}
                />
              ) : null}
              {shows === "conversation" ? (
                <QueuedList queued={conversation?.snapshot.queued} agent={agentKind} />
              ) : null}
              {showConversation && waiting ? (
                <WaitingCard
                  agent={agentKind}
                  question={waiting.question}
                  dialog={dialog}
                  clipped={waiting.clipped === true}
                  stepAbove={requestAbove(newestEntry)}
                  answerable={question.answerable}
                  loading={question.loading}
                  status={question.status}
                  onAnswer={question.answer}
                  onEscape={sendEscape}
                  onShowTerminal={() => choose("terminal")}
                  onTyping={setCardTyping}
                  hardwareKeyboard={hardwareKeyboard}
                  returnAddsLine={returnHadShift}
                  // Measured against what the keyboard and composer leave, keyboard up or not, so
                  // its choices never draw under the composer and Esc stays in reach.
                  maxDialogHeight={dialogMaxHeight(
                    availableHeight === null
                      ? null
                      : availableHeight -
                          CARD_CHROME_HEIGHT -
                          ABOVE_CARD_HEIGHT -
                          (composerHidden ? 0 : composerHeight),
                  )}
                />
              ) : null}
            </FadingLayer>
          ) : null}
          {/* Spec 12: dim the last screen; never unmount it. A chat only fades: it stays worth
              reading, and the header, banner and waiting question say why it is paused. */}
          {dimmed && stream && !showConversation && !ended ? (
            <StatusOverlay text={overlay} tone="muted" />
          ) : null}
        </View>
        {ended ? null : (
          // Hidden, not removed, while the card takes the answer, so a composer draft stays.
          <View
            testID="composer"
            style={composerHidden ? { display: "none" } : undefined}
            onLayout={({ nativeEvent: { layout } }) => {
              // Hidden for the card, it measures 0; its last height stays for after.
              if (Number.isFinite(layout.height) && layout.height > 0)
                setComposerHeight(layout.height);
            }}
          >
            <Composer
              onSubmitLine={barSubmit}
              onTerminalInput={barInput}
              onTypeDraft={barDraft}
              // A raw stream's xterm knows best, but only for terminals whose computer tracks it;
              // Herdr's stream is redrawn without the alternate screen, so it stays unknown.
              alternateScreen={
                facts.alternateReal
                  ? raw
                    ? vtStatus?.alternate
                    : session?.alternateScreen
                  : undefined
              }
              liveKeysAllowed={facts.alternateReal}
              agent={session?.agent}
              sessionState={session?.state}
              receipts={showConversation}
              chatInput={showConversation}
              hideKeys={showConversation && waiting !== null}
              onSecretChange={setSecretActive}
              onSecretSent={secretHold.begin}
              holdReason={composerHold}
              secretPrompt={facts.secret}
              terminalControls={
                terminalSupported && !readingMode && !showConversation
                  ? terminalControls
                  : undefined
              }
              hardwareKeyboard={hardwareKeyboard}
              returnAddsLine={returnHadShift}
              returns={returns}
              covered={covered}
              barHidden={composerHidden}
              availableHeight={availableHeight}
              fp={fp ?? ""}
              sessionId={sessionId}
              accent={accent}
              showChips={
                facts.cursorReal &&
                wantsReply(session?.state ?? "unknown", conn?.events[sessionId]?.at(-1)?.kind)
              }
            />
          </View>
        )}
      </View>
    </KeyboardAvoidingView>
  );
}
