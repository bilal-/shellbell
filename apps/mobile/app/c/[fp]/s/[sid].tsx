import {
  CONVERSATION_FEATURE,
  dialogQuestion,
  type PromptAnswer,
  promptDialog,
  type SessionChat,
  type TerminalMouseClick,
} from "@shellbell/protocol";
import * as Haptics from "expo-haptics";
import { useKeepAwake } from "expo-keep-awake";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BackHandler, Pressable, Text, View } from "react-native";
import {
  KeyboardAvoidingView,
  KeyboardController,
  useKeyboardState,
} from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ActivityBar } from "../../../../src/conversation/ActivityBar";
import { turnHaptic } from "../../../../src/conversation/activity";
import {
  readBackgroundCount,
  readRunningTray,
  type TrayItem,
} from "../../../../src/conversation/agentStatus";
import { agyTail, agyTailRows } from "../../../../src/conversation/agyTail";
import {
  ChatChecking,
  ChatNotice,
  ChatOpening,
  ChatStart,
  ChatUnavailableBanner,
} from "../../../../src/conversation/ChatPlaceholders";
import {
  CODEX_INTEGRATION_HINT,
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
  chatComposerHold,
  chatNoneText,
  chatSwitchNotice,
} from "../../../../src/conversation/chat-status";
import type { FileOpener } from "../../../../src/conversation/LinkedText";
import {
  advanceTail,
  newTailMemory,
  SECRET_SETTLE_MS,
  type TailMemory,
} from "../../../../src/conversation/liveTail";
import { Fade } from "../../../../src/conversation/motion";
import { offersChat } from "../../../../src/conversation/preopen";
import { QueuedList } from "../../../../src/conversation/QueuedList";
import { ReceiptView } from "../../../../src/conversation/ReceiptView";
import {
  localRefusal,
  RECEIPT_LAND_GRACE_MS,
  RECEIPT_SENT_FADE_MS,
  RECEIPT_WAIT_MAX_MS,
  receiptFromOutcome,
  receiptPlace,
  refusalText,
  type SendReceipt,
  sendingReceipt,
  sentMessage,
  settleReceipt,
} from "../../../../src/conversation/receipt";
import {
  dialogMaxHeight,
  requestAbove,
  WaitingCard,
} from "../../../../src/conversation/WaitingCard";
import { agentWaiting } from "../../../../src/conversation/waiting";
import { openFile } from "../../../../src/files/open-file";
import { agentName, blockedPrompt } from "../../../../src/input/agentPrompt";
import {
  type ComposedInputResult,
  fireInput,
  INPUT_DELIVERY_UNKNOWN,
  INPUT_NOT_SENT,
  NOT_SENT_OFFLINE,
  NOT_SENT_PAUSED,
  withDeliveryTimeout,
} from "../../../../src/input/fireInput";
import { InputBar } from "../../../../src/input/InputBar";
import { inputTextExceedsLimit, lineExceedsLimit } from "../../../../src/input/limits";
import { lineText, textScreen } from "../../../../src/input/secretPrompt";
import { terminalInputFacts } from "../../../../src/input/terminalFacts";
import { returnHadShift, useHardwareKeyboard } from "../../../../src/input/useHardwareKeyboard";
import { useScreenReader } from "../../../../src/input/useScreenReader";
import { conversationCache } from "../../../../src/net/conversation-cache";
import { connectionManager, type FocusedViewLease } from "../../../../src/net/manager";
import type { MobileConversationSnapshot } from "../../../../src/net/mobile-conversation";
import { dismissComputerNotifications } from "../../../../src/notifications";
import { ScreenView } from "../../../../src/screen/ScreenView";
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
import { activeBackends, backendLabel, cursorIsInferred } from "../../../../src/util/backends";
import { connectionNotice } from "../../../../src/util/connection-state";
import { sidFromRoute } from "../../../../src/util/routes";
import { sessionStatusLine, sessionTitle } from "../../../../src/util/session-label";
import { cursorBlinks, sessionEnded, wantsReply } from "../../../../src/util/session-state";
import { transportPaused } from "../../../../src/util/transport-state";

/**
 * Agents whose dialogs Chat answers. Claude Code's and Codex's take a digit, checked on real
 * screens; Antigravity's are answered only when they read as the same kind of numbered dialog,
 * and the computer re-reads its screen before and while typing either way.
 */
const ANSWERING_AGENTS: ReadonlySet<string> = new Set(["claude", "codex", "agy"]);
/** The waiting card's title row, "More options" and padding, around its dialog. */
const CARD_CHROME_HEIGHT = 94;
/** Kept over the waiting card for the activity bar and a sliver of the chat. */
const ABOVE_CARD_HEIGHT = 48;
/** How long a dialog shows before its choices take a tap. */
const ANSWER_ARM_MS = 400;
/** One read-only copy per kept snapshot, so the memoised conversation isn't redrawn per frame. */
const readOnlyCopies = new WeakMap<
  Readonly<MobileConversationSnapshot>,
  Readonly<MobileConversationSnapshot>
>();

/** The last rows Chat showed, kept read-only under the banner while it can't update. */
function lastRowsSnapshot(
  snapshot: Readonly<MobileConversationSnapshot>,
): Readonly<MobileConversationSnapshot> {
  let copy = readOnlyCopies.get(snapshot);
  if (!copy) {
    copy = readOnlyCopy(snapshot);
    readOnlyCopies.set(snapshot, copy);
  }
  return copy;
}

function readOnlyCopy(
  snapshot: Readonly<MobileConversationSnapshot>,
): Readonly<MobileConversationSnapshot> {
  return {
    ...snapshot,
    state: "ready",
    historyStatus: "idle",
    canRequestOlder: false,
    caughtUp: null,
    notice: null,
    reason: null,
  };
}

/**
 * The route's screen. Each session gets a screen of its own: when the route's computer or session
 * changes in place, as a notification tap can do, everything the screen remembered about the
 * last one starts afresh.
 */
export default function Session() {
  const { fp, sid } = useLocalSearchParams<{ fp: string; sid: string }>();
  return <SessionScreen key={JSON.stringify([fp, sidFromRoute(sid ?? "")])} />;
}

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
  const instance = session?.instance;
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
  /** Whether to hold the conversation subscription; kept while chat is briefly off or hidden. */
  const conversationWanted = preferredMode(chosen, runningAgent, chat) === "chat";
  const conversationWantedRef = useRef(conversationWanted);
  conversationWantedRef.current = conversationWanted;
  const mouseSupported =
    activeBackends(conn?.hello).find((backend) => backend.name === session?.backend)?.capabilities
      .mouseClick === true;
  const inputReady = !transportPaused(conn);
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
  /**
   * A secret was sent during this step: its echo may arrive at any time until the step ends, so
   * the screen stays private until then, and for at least `SECRET_SETTLE_MS`.
   */
  const secretHold = useRef<{ step: string | null; at: number } | null>(null);
  const runningStepNow = useRef<string | null>(null);
  /** The latest send from Chat; a new send replaces it and a tap dismisses it. */
  const [receipt, setReceipt] = useState<SendReceipt | null>(null);
  const updateReceipt = (next: (current: SendReceipt | null) => SendReceipt | null) =>
    setReceipt(next);
  /**
   * Sends terminal input, or says in plain words why the phone can't (an empty string when there
   * is simply nothing to send).
   */
  const fireTerminalInput = (
    data: string,
    paste = false,
    submit = false,
    requestId?: string,
    /** The chat on screen, for input sent from Chat; the computer refuses it if it changed. */
    expectChat?: string,
  ): Promise<unknown> | string => {
    const c = connectionManager.get(fp ?? "");
    if (!data) return "";
    // A terminal that takes only whole lines gets the line, by the same rules.
    if (!terminalSupported && !submit)
      return "This terminal doesn’t take typed input from the phone.";
    if (!inputReady) return NOT_SENT_PAUSED;
    if (!c?.online) return NOT_SENT_OFFLINE;
    const reqId = requestId ?? c.newReqId();
    const expect = expectChat ? { expect: { chat: expectChat } } : {};
    const message = !terminalSupported
      ? { type: "input.line" as const, reqId, sessionId, text: data, ...expect }
      : paste
        ? { type: "input.paste" as const, reqId, sessionId, text: data, submit, ...expect }
        : {
            type: "input.terminal" as const,
            reqId,
            sessionId,
            data: data + (submit ? "\r" : ""),
            ...expect,
          };
    if (message.type === "input.line" ? lineExceedsLimit(data) : inputTextExceedsLimit(message))
      return "Too long to send in one go. Send a shorter part.";
    return fireInput(c, message, pendingInputHooks(fp ?? "", sessionId));
  };
  const sayRefusal = (outcome: unknown) => {
    const result = receiptFromOutcome("", outcome, agentKind);
    if (result.state === "refused") toast(result.text);
    return result;
  };
  const sendTerminalInput = (data: string, paste = false, submit = false) => {
    const sent = fireTerminalInput(data, paste, submit);
    if (typeof sent === "string") {
      if (sent) toast(sent);
      return false;
    }
    void sent.then(sayRefusal);
    return true;
  };
  /** Types a draft into the terminal's own line, and says whether it got there. */
  const typeDraft = async (data: string, reqId: string): Promise<ComposedInputResult> => {
    const sent = fireTerminalInput(data, false, false, reqId);
    if (typeof sent === "string") {
      if (sent) toast(sent);
      return INPUT_NOT_SENT;
    }
    const outcome = await sent;
    if (outcome === INPUT_NOT_SENT) return outcome;
    const { state } = sayRefusal(outcome);
    return state === "unknown" ? INPUT_DELIVERY_UNKNOWN : state === "sent";
  };
  /**
   * The composer's send. In Chat its outcome is the receipt under the conversation; in Terminal a
   * refusal is a toast. After 10 s without an ack the outcome is unknown, the draft stays, and a
   * late ack still updates the receipt.
   */
  const submitTerminalLine = async (
    text: string,
    reqId: string,
    options?: { secret: true },
  ): Promise<ComposedInputResult> => {
    const inChat = showConversation;
    const agent = agentKind;
    const report = (next: SendReceipt) => {
      if (inChat) updateReceipt((current) => settleReceipt(current, next));
      else if (next.state === "refused") toast(next.text);
    };
    const expectChat = inChat ? inputChat : undefined;
    // What was sent, so "Sent" can wait to show under it rather than under an older message.
    // Nothing of a secret's: its receipt says only how the send went.
    const message = sentMessage(text, {
      secret: options?.secret,
      after: conversation?.snapshot.entries.at(-1)?.id ?? null,
      busy: session?.state === "running",
      queued: conversation?.snapshot.queued,
    });
    if (inChat) updateReceipt(() => sendingReceipt(reqId, message));
    // Chat sends only into the conversation it shows; without a found chat there is none to name.
    if (inChat && !expectChat) {
      report(localRefusal(reqId, "Not sent: the chat is still opening. Your draft is still here."));
      return false;
    }
    const sent = fireTerminalInput(
      terminalSupported ? text.replace(/\r?\n/g, "\r") : text,
      pasteSupported,
      true,
      reqId,
      expectChat,
    );
    if (typeof sent === "string") {
      report(localRefusal(reqId, sent || refusalText(undefined, agent)));
      return INPUT_NOT_SENT;
    }
    const outcome = await withDeliveryTimeout(sent, (late) =>
      report(receiptFromOutcome(reqId, late, agent)),
    );
    const result = receiptFromOutcome(reqId, outcome, agent);
    report(result);
    if (result.state === "unknown") return INPUT_DELIVERY_UNKNOWN;
    if (outcome === INPUT_NOT_SENT) return INPUT_NOT_SENT;
    return result.state === "sent";
  };
  const mouseMode = mouseSupported && inputReady && !readingMode && mouseOn;
  useEffect(() => {
    if (!inputReady || !mouseSupported) setMouseOn(false);
  }, [inputReady, mouseSupported]);
  const sendMouse = (click: TerminalMouseClick) => {
    const c = connectionManager.get(fp ?? "");
    if (!mouseMode || !c?.online || mousePending.current) return;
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
  /**
   * Another screen covers this one, which stays mounted. Its rows live on only in the
   * conversation cache, so they expire after two minutes and on a memory warning.
   */
  const covered = useRef(false);
  const releaseRows = useRef(() => {});

  useFocusEffect(
    useCallback(() => {
      onScreen.current = true;
      covered.current = false;
      const claimed = connectionManager.claimView(fp ?? "", sessionId, {
        conversation: conversationWantedRef.current,
      });
      claimed.setRawStream(rawWantedRef.current);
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
  const ended =
    sessionEnded(conn?.sessions ?? [], sessionId, stream, conn?.sessionsComplete !== false) ||
    (conn?.status === "online" && conn.sessionsComplete !== false && !session && !stream);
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
    ...(chat ? { chat } : {}),
  });
  const showConversation = shows !== "terminal";
  // The agent exited while Chat showed it: the session is a terminal again, and says why once.
  // Compared between committed renders, so a render React throws away can't lose the notice.
  const inChatWithAgent =
    running && preferredMode(chosen, runningAgent, chat) === "chat" && chatOffered;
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
  // Rows stay on screen, read-only, while the computer can't send new ones: under a banner or
  // or dimmed while it opens the same chat again. Memory only.
  const lastRows = useRef<{
    chat: string | undefined;
    agent: string | undefined;
    snapshot: Readonly<MobileConversationSnapshot>;
  } | null>(null);
  releaseRows.current = () => {
    lastRows.current = null;
  };
  // Gone with the view, once the owner turns chat off, and while another screen covers this one.
  if (!chatOffered || conversationState === "disabled" || covered.current) lastRows.current = null;
  // Coming back within two minutes: the rows kept in memory show at once, dimmed, until the
  // computer's first page replaces them.
  if (!lastRows.current && !covered.current && chatOffered && conversationState !== "disabled") {
    const kept = conversationCache.peek(fp ?? "", sessionId);
    if (kept) lastRows.current = { ...kept };
  }
  const liveEntries = conversation?.snapshot.entries.length ?? 0;
  /** The chat the rows on screen belong to, as their own stream named it. */
  const streamChat = conversation?.snapshot.chat ?? undefined;
  /**
   * The session list already names another chat than the rows on screen: the computer has
   * moved on, and its clear and first page for the new chat haven't arrived yet.
   */
  const rowsChat = streamChat ?? heldChat;
  const staleRows =
    liveEntries > 0 && chatId !== undefined && rowsChat !== undefined && rowsChat !== chatId;
  /**
   * Input from Chat names the chat of the rows on screen, and only while the session list
   * agrees. A computer that tracks chats but whose stream hasn't named one yet gets no input.
   */
  const notStarted = chat?.state === "none" && chat.reason === "not-started";
  // A new agent's first message names the session's start id: there is no stream to name one.
  // Once its conversation is found, input goes back to naming the stream's own chat.
  const inputChat = notStarted
    ? chat.id
    : chat?.state === "found" && !staleRows
      ? streamChat
      : undefined;
  if (conversation && liveEntries > 0 && !covered.current)
    lastRows.current = {
      // The chat their own stream named, the same rule the cache keeps them by.
      chat: rowsChat,
      agent: agentKind,
      snapshot: conversation.snapshot,
    };
  // Rows belong to one chat: a different chat never shows them, dimmed or not.
  const keptRows =
    lastRows.current && (chatId === undefined || lastRows.current.chat === chatId)
      ? lastRows.current
      : null;
  /** The same chat opening again: its earlier rows stay, dimmed, until the new page swaps in. */
  const dimmedRows = staleRows
    ? // Rows held through a reconnect go once the session names another chat.
      heldChat === undefined
      ? lastRows.current
      : null
    : shows === "opening" && liveEntries === 0 && keptRows && keptRows.chat === chatId
      ? keptRows
      : null;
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
  const conversationShown =
    !!conversation &&
    shows !== "start" &&
    shows !== "unavailable-banner" &&
    !staleRows &&
    (shows === "conversation" || conversation.snapshot.entries.length > 0);
  const receiptUnder = conversationShown ? receiptAt.under : null;
  // Kept while the receipt stays the same, so the conversation showing it isn't drawn again for
  // every terminal frame.
  const receiptView = useMemo(
    () =>
      receipt && !receiptWaits ? (
        <ReceiptView key={receipt.id} receipt={receipt} onDismiss={() => setReceipt(null)} />
      ) : null,
    [receipt, receiptWaits],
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
  }, [sentId]);
  /**
   * Under a banner, only the same agent's last rows stay, and never under a chat the session
   * list names as another one.
   */
  const readOnlyRows =
    shows === "unavailable-banner" &&
    lastRows.current &&
    (!chat?.agent || lastRows.current.agent === chat.agent) &&
    (chatId === undefined || lastRows.current.chat === chatId)
      ? lastRows.current
      : null;
  const chatRows =
    shows === "unavailable-banner"
      ? readOnlyRows && {
          from: "read-only" as const,
          snapshot: lastRowsSnapshot(readOnlyRows.snapshot),
          agent: readOnlyRows.agent,
          chat: readOnlyRows.chat,
        }
      : conversation && conversationShown
        ? {
            from: "live" as const,
            snapshot: conversation.snapshot,
            agent: agentKind,
            chat: rowsChat,
          }
        : dimmedRows && {
            from: "dimmed" as const,
            snapshot: lastRowsSnapshot(dimmedRows.snapshot),
            agent: dimmedRows.agent,
            chat: dimmedRows.chat,
          };
  // The list starts over only for another chat, not when a chat's name arrives or it reconnects.
  const listChat = useRef<{ chat: string | undefined; count: number }>({
    chat: undefined,
    count: 0,
  });
  if (chatRows?.chat !== undefined && chatRows.chat !== listChat.current.chat)
    listChat.current = {
      chat: chatRows.chat,
      count: listChat.current.count + (listChat.current.chat === undefined ? 0 : 1),
    };
  const listKey = `${sessionId}:${listChat.current.count}`;
  // A different chat replaces the old rows; the notice says why the screen changed.
  const seenChat = useRef<{ id: string; agent?: string } | null>(null);
  const [switchNotice, setSwitchNotice] = useState<string | null>(null);
  const chatAgent = chat?.agent;
  useEffect(() => {
    if (chatId === undefined) return;
    const seen = seenChat.current;
    if (seen && seen.id !== chatId)
      setSwitchNotice(chatSwitchNotice(seen, chatAgent ? { agent: chatAgent } : {}));
    seenChat.current = { id: chatId, ...(chatAgent && { agent: chatAgent }) };
  }, [chatId, chatAgent]);
  const notice = chatOffered && conversationState !== "disabled" ? switchNotice : null;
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
  // asks the computer for snapshots while it is on.
  const rawWanted = !readingMode && !mouseMode;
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
  // The screen the computer streams under Chat: the raw terminal's rows, or the snapshot.
  const liveScreen = vtStatus
    ? textScreen(vtStatus.rows, vtStatus.cursorY)
    : (stream?.screen ?? fallbackScreen);
  // Text rows for the agent's status line; the same screen, read on the phone only.
  const snapshotScreen = stream?.screen ?? fallbackScreen;
  const screenRows = useMemo(
    () => vtStatus?.rows ?? snapshotScreen?.lines.map(lineText) ?? null,
    [vtStatus, snapshotScreen],
  );
  /** Only Chat stops for an answer; the terminal is where it is given. */
  const waiting =
    showConversation && agentKind
      ? agentWaiting({
          sessionState: session?.state,
          prompt: liveScreen ? blockedPrompt(liveScreen) : null,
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
  runningStepNow.current = runningStep;
  // A secret's hold ends once its step has changed or the turn has finished, and not before
  // 2 s. Blocked or unknown is not finished: the same step can resume and echo the secret.
  const turnFinished =
    runningStep === null && (session?.state === "finished" || session?.state === "editing");
  const hold = secretHold.current;
  if (
    hold &&
    Date.now() - hold.at >= SECRET_SETTLE_MS &&
    (runningStep !== hold.step || turnFinished)
  )
    secretHold.current = null;
  /**
   * Nothing read from the screen while a password prompt shows, Secret input is open, or a
   * secret sent in this step may still echo: a long secret's echo can wrap past any prompt row
   * the filters know, and arrive late.
   */
  const privateScreen = facts.secret || secretActive || secretHold.current !== null;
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
  // The agent's own tray of running work. Its identity holds while it reads the same, so the
  // conversation doesn't re-render for every terminal frame.
  const trayMemory = useRef<TrayItem[] | null>(null);
  const tray =
    showConversation && screenRows && !privateScreen
      ? readRunningTray(agentKind, screenRows)
      : null;
  if (JSON.stringify(tray) !== JSON.stringify(trayMemory.current)) trayMemory.current = tray;
  const screenRunning = trayMemory.current;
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
    dimmed: dimmedRows !== null || (chat?.state === "found" && !inputChat),
    agent: agentKind,
  });
  // The card takes the answer, so a composer held shut under it would only take its room. A
  // password prompt keeps the composer: that is where the password goes.
  const composerHidden =
    showConversation &&
    waiting !== null &&
    (cardTyping || (composerHold !== null && !facts.secret && !secretActive));
  /**
   * The agent's menu with its whole dialog, when Chat can answer it: Claude Code or Codex, the
   * chat named, nothing private on screen. The computer types an answer only while this very
   * dialog is on its screen.
   */
  const dialog = useMemo(
    () =>
      waiting && liveScreen && !privateScreen && inputChat && ANSWERING_AGENTS.has(agentKind ?? "")
        ? promptDialog(liveScreen)
        : null,
    [waiting, liveScreen, privateScreen, inputChat, agentKind],
  );
  // The question, not the screen: the highlight moving or a box ticked while an answer is typed
  // doesn't make it a new question to arm or answer again.
  const dialogKey = dialog ? dialogQuestion(dialog) : null;
  // A dialog's choices take taps a moment after it appears, so a tap meant for what was there
  // before can't land on it.
  const [armedKey, setArmedKey] = useState<string | null>(null);
  // The dialog answered from here, so it takes no second answer while it is still on screen.
  const [answeredKey, setAnsweredKey] = useState<string | null>(null);
  useEffect(() => {
    // Once a dialog is gone, the same one coming back is a new question: it arms again.
    setArmedKey(null);
    if (dialogKey === null) {
      setAnsweredKey(null);
      return;
    }
    const timer = setTimeout(() => setArmedKey(dialogKey), ANSWER_ARM_MS);
    return () => clearTimeout(timer);
  }, [dialogKey]);
  const answerable = dialogKey !== null && armedKey === dialogKey && answeredKey !== dialogKey;
  const answer = (choice: PromptAnswer) => {
    const c = connectionManager.get(fp ?? "");
    if (!dialog || !inputChat || !answerable) return;
    if (!inputReady || !c?.online) {
      toast("Not sent: your computer isn’t connected.");
      return;
    }
    const key = dialogKey;
    setAnsweredKey(key);
    void fireInput(
      c,
      {
        type: "input.answer",
        reqId: c.newReqId(),
        sessionId,
        answer: choice,
        expect: { chat: inputChat, prompt: dialog.key },
      },
      pendingInputHooks(fp ?? "", sessionId),
    ).then((outcome) => {
      const result = receiptFromOutcome("", outcome, agentKind);
      if (result.state === "refused") {
        toast(result.text);
        // Nothing was typed, so the dialog, if still there, can be answered again.
        setAnsweredKey((current) => (current === key ? null : current));
      } else if (result.state === "unknown") toast(result.text);
    });
  };
  // Codex's questions that don't wait: a tapped choice is sent as the next message. Whether it
  // went, so a refused choice can be tapped again.
  const pickRef = useRef<(choice: string) => Promise<boolean>>(async () => false);
  pickRef.current = async (choice: string) => {
    const c = connectionManager.get(fp ?? "");
    if (!c) return false;
    const result = await submitTerminalLine(choice, c.newReqId());
    // Not sure it arrived: never offered again, as a second tap could answer twice.
    return result === true || result === INPUT_DELIVERY_UNKNOWN;
  };
  const pickAnswer = useCallback((choice: string) => pickRef.current(choice), []);
  const sendEscape = () => {
    // Esc on a dialog Chat can read cancels only that dialog.
    if (dialog) {
      answer({ kind: "esc" });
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
  const sourceLabel = conn?.quiet
    ? "Not answering"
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
    if (conversation?.snapshot.reason === "unbound" && session?.agent?.kind === "codex")
      useConnectionsStore.getState().patch(fp ?? "", () => ({ toast: CODEX_INTEGRATION_HINT }));
    setReadingMode(false);
    setMouseOn(false);
    setSearchOpen(false);
    setSelecting(false);
    choose("chat");
  };
  /** The computer's list, also for a session opened straight from the home screen. */
  const toSessions = () => router.dismissTo(`/c/${fp}`);
  const dimmed = transportPaused(conn);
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
                              onTerminal: () => choose("terminal"),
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
        {keyboardVisible ? null : <TransportStatus fp={fp ?? ""} pausedOnly />}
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
            ) : !stream ? (
              <EmptyState text="Waiting for output…" />
            ) : (
              <ScreenView
                hideToolbar={keyboardVisible}
                terminalControls={terminalControls}
                inputReady={inputReady && terminalSupported && !readingMode && !showConversation}
                hardwareKeyboard={hardwareKeyboard}
                screenReader={screenReader}
                covered={showConversation}
                onInput={(data) => sendTerminalInput(data)}
                onPaste={
                  pasteSupported
                    ? (text, submit) => sendTerminalInput(text, true, submit)
                    : undefined
                }
                readingMode={readingMode}
                mouseMode={mouseMode}
                onMouseClick={sendMouse}
                onVtStatus={(status) => {
                  if (stream.vt) setVtContext({ log: stream.vt.log, status });
                }}
                onVtError={(source, reason) =>
                  focusedLease?.rendererError(source, reason, viewRevision)
                }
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
          {showConversation ? (
            // Chat and Terminal cross-fade: Chat fades in over the terminal and out to reveal it.
            <Fade
              inMs={120}
              outMs={120}
              style={{ position: "absolute", inset: 0, backgroundColor: tokens.bg }}
            >
              <View style={{ flex: 1 }}>
                {notice ? <ChatNotice text={notice} /> : null}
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
                {shows === "start" ? (
                  <ChatStart agent={agentKind} />
                ) : chatRows ? (
                  // One list for live, dimmed and read-only rows alike, so a reconnect never
                  // moves the owner from what they were reading.
                  <>
                    {chatRows.from === "dimmed" ? <ChatChecking /> : null}
                    <View
                      testID={chatRows.from === "dimmed" ? "chat-dimmed" : undefined}
                      style={{ flex: 1, opacity: chatRows.from === "dimmed" ? 0.5 : 1 }}
                    >
                      <ConversationView
                        key={listKey}
                        snapshot={chatRows.snapshot}
                        onLoadOlder={loadOlderConversation}
                        accent={accent}
                        files={fileLinks}
                        agent={chatRows.agent}
                        {...(chatRows.from === "live"
                          ? {
                              working: session?.state === "running",
                              idle: session?.state === "finished" || session?.state === "editing",
                              screenBackground:
                                screenRows && !privateScreen
                                  ? readBackgroundCount(agentKind, screenRows)
                                  : null,
                              screenRunning,
                              liveTail,
                              onPickAnswer: composerHold === null ? pickAnswer : undefined,
                              waitingQuestion: waiting
                                ? [waiting.question, ...(dialog?.body ?? [])]
                                    .filter(Boolean)
                                    .join("\n")
                                : null,
                              receipt: receiptUnder !== null ? receiptView : null,
                              receiptUnder,
                            }
                          : {})}
                      />
                    </View>
                  </>
                ) : shows === "unavailable-banner" ? null : awaitingFirstPage ? (
                  <ChatStart agent={agentKind} quiet={!notStarted} />
                ) : (
                  <ChatOpening agent={agentKind} />
                )}
              </View>
              {receiptUnder === null ? receiptView : null}
              {agentKind ? (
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
              {waiting ? (
                <WaitingCard
                  agent={agentKind}
                  question={waiting.question}
                  dialog={dialog}
                  clipped={waiting.clipped === true}
                  stepAbove={requestAbove(newestEntry)}
                  answerable={answerable}
                  onAnswer={answer}
                  onEscape={sendEscape}
                  onShowTerminal={() => choose("terminal")}
                  onTyping={setCardTyping}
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
            </Fade>
          ) : null}
          {/* Spec 12: dim the last screen; never unmount it. */}
          {dimmed && (stream || showConversation) && !ended ? (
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
            <InputBar
              onSubmitLine={submitTerminalLine}
              onTerminalInput={terminalSupported ? (data) => sendTerminalInput(data) : undefined}
              onTypeDraft={terminalSupported ? typeDraft : undefined}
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
              onSecretSent={() => {
                secretHold.current = { step: runningStepNow.current, at: Date.now() };
              }}
              holdReason={composerHold}
              secretPrompt={facts.secret}
              terminalControls={
                terminalSupported && !readingMode && !showConversation
                  ? terminalControls
                  : undefined
              }
              hardwareKeyboard={hardwareKeyboard}
              returnAddsLine={returnHadShift}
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
