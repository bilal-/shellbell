import type { SessionChat } from "@shellbell/protocol";
import { type RefObject, useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { conversationCache } from "../net/conversation-cache";
import { type MobileConversationSnapshot, withoutGap } from "../net/mobile-conversation";
import type { ChatConversationState, ChatShows } from "./chat-mode";
import { newReadingPlace, type ReadingPlace } from "./reading-place";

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
    entries: withoutGap(snapshot.entries),
    state: "ready",
    historyStatus: "idle",
    canRequestOlder: false,
    caughtUp: null,
    notice: null,
    reason: null,
  };
}

/**
 * Which messages Chat shows: the live ones, the last ones kept read-only while the computer can't
 * send new ones, or the same chat's dimmed while it opens again. Never another chat's.
 */
export function useChatRows({
  fp,
  sessionId,
  conversation,
  chat,
  agentKind,
  chatOffered,
  conversationState,
  shows,
  covered,
}: {
  fp: string | undefined;
  sessionId: string;
  conversation: { readonly snapshot: Readonly<MobileConversationSnapshot> } | undefined;
  /** The computer's chat status for the session. */
  chat: SessionChat | undefined;
  agentKind: string | undefined;
  chatOffered: boolean;
  conversationState: ChatConversationState | undefined;
  shows: ChatShows;
  /** Another screen covers this one, which then shows only what the conversation cache keeps. */
  covered: RefObject<boolean>;
}) {
  const chatId = chat?.state === "found" ? chat.id : undefined;
  const heldChat = conversation?.snapshot.heldChat ?? undefined;
  // Rows stay on screen, read-only, while the computer can't send new ones: under a banner or
  // or dimmed while it opens the same chat again. Memory only.
  const lastRows = useRef<{
    chat: string | undefined;
    agent: string | undefined;
    snapshot: Readonly<MobileConversationSnapshot>;
  } | null>(null);
  // The rows kept from when this screen was left. They go two minutes later, or sooner to save
  // memory, and the screen lets go of them with the cache.
  const cached = useSyncExternalStore(
    conversationCache.subscribe,
    useCallback(() => conversationCache.peek(fp ?? "", sessionId), [fp, sessionId]),
  );
  // Gone with the view and once the owner turns chat off. A chat known to be fresh and empty has
  // replaced theirs.
  const notStarted = chat?.state === "none" && chat.reason === "not-started";
  const noRows = !chatOffered || conversationState === "disabled" || notStarted;
  // Under another screen the list stays mounted on the cached rows alone, so coming back finds the
  // same place with the same cards open.
  if (noRows || covered.current) lastRows.current = null;
  useEffect(() => {
    if (notStarted) conversationCache.forgetSession(fp ?? "", sessionId);
  }, [notStarted, fp, sessionId]);
  // Coming back within two minutes: the rows kept in memory show at once, dimmed, until the
  // computer's first page replaces them.
  if (!lastRows.current && !noRows && cached) lastRows.current = { ...cached };
  /** The chat the rows on screen belong to, as their own stream named it. */
  const streamChat = conversation?.snapshot.chat ?? undefined;
  /**
   * The session list already names another chat than the rows on screen: the computer has
   * moved on, and its clear and first page for the new chat haven't arrived yet.
   */
  const rowsChat = streamChat ?? heldChat;
  // The chat a fresh one replaced: its stream can outlast the "not started" status for a moment.
  const cleared = useRef<string | undefined>(undefined);
  const wasNotStarted = useRef(false);
  if (notStarted && !wasNotStarted.current && rowsChat !== undefined) cleared.current = rowsChat;
  // Its stream has ended, or it was resumed and is the session's own chat again.
  else if (
    (rowsChat !== undefined && rowsChat !== cleared.current) ||
    (chatId !== undefined && chatId === cleared.current)
  )
    cleared.current = undefined;
  wasNotStarted.current = notStarted;
  const replaced = rowsChat !== undefined && rowsChat === cleared.current && rowsChat !== chatId;
  const liveEntries = replaced ? 0 : (conversation?.snapshot.entries.length ?? 0);
  const staleRows =
    replaced ||
    (liveEntries > 0 && chatId !== undefined && rowsChat !== undefined && rowsChat !== chatId);
  if (conversation && liveEntries > 0 && !covered.current && !notStarted)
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
  const conversationShown =
    !!conversation &&
    shows !== "start" &&
    shows !== "unavailable-banner" &&
    !staleRows &&
    (shows === "conversation" || conversation.snapshot.entries.length > 0);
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
  // The place goes with the rows it is a place in: a list of other rows starts its own.
  const place = useRef<{ list: string; value: ReadingPlace } | null>(null);
  if (!chatRows) place.current = null;
  else if (place.current?.list !== listKey)
    place.current = {
      list: listKey,
      value: (cached?.chat === chatRows.chat && cached?.place) || newReadingPlace(),
    };
  return {
    chatRows,
    listKey,
    place,
    liveEntries,
    streamChat,
    staleRows,
    notStarted,
    conversationShown,
    dimmed: dimmedRows !== null,
    release: () => {
      lastRows.current = null;
    },
  };
}
