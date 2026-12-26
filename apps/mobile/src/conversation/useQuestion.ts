import {
  dialogQuestion,
  type PromptAnswer,
  type PromptDialog,
  type PromptScreen,
  promptDialog,
} from "@shellbell/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { fireInput, INPUT_DELIVERY_UNKNOWN } from "../input/fireInput";
import { connectionManager } from "../net/manager";
import { pendingInputHooks } from "../store/connections";
import { useLasting } from "../ui/useLasting";
import { receiptFromOutcome } from "./receipt";
import type { AgentWaiting } from "./waiting";

/**
 * The agents whose questions Chat answers. Claude Code's and Codex's were checked on their real
 * screens; Antigravity's are answered only when they read as the same kind of numbered dialog,
 * and the computer re-reads the screen before and while typing either way.
 */
const ANSWERING_AGENTS: ReadonlySet<string> = new Set(["claude", "codex", "agy"]);
/** How long a dialog shows before its choices take a tap. */
const ANSWER_ARM_MS = 400;
/** After a reconnect, how long a question stays while the chat is still being opened again. */
const REOPEN_MS = 8000;
/** How long it stays once the chat is open, while the terminal is still being drawn again. */
const REDRAW_MS = 1500;
/** An answer still on its way after this says so; a quick one says nothing. */
const SENDING_SHOWN_MS = 500;
/** An answer the computer hasn't confirmed by now is on a bad connection. */
const UNCONFIRMED_MS = 10_000;

interface Held {
  readonly waiting: AgentWaiting;
  readonly dialog: PromptDialog;
  readonly chat: string;
}

/**
 * The question the agent is waiting on, and answering it from Chat. The computer types an answer
 * only while that very dialog is on its screen.
 *
 * A question outlives a dropped connection: the card keeps it, with whatever the owner was
 * typing, and takes an answer again once the computer shows the same question.
 */
export function useQuestion({
  fp,
  sessionId,
  agent,
  shown,
  waiting,
  screen,
  hidden,
  chat,
  listedChat,
  connected,
  pauseShown,
  toast,
}: {
  fp: string;
  sessionId: string;
  agent: string | undefined;
  /** Chat is on screen, for a session that hasn't ended. */
  shown: boolean;
  /** What the session and its screen say right now. */
  waiting: AgentWaiting | null;
  screen: PromptScreen | undefined;
  /** Something private may be on the terminal, so nothing is read from it or kept. */
  hidden: boolean;
  /** The chat input goes to; none while it is still being opened. */
  chat: string | undefined;
  /** The chat the session list names, which can be known before `chat` is. */
  listedChat: string | undefined;
  connected: boolean;
  /** The screen already says that the connection is paused. */
  pauseShown: boolean;
  toast: (message: string) => void;
}) {
  const live = useMemo(
    () =>
      waiting && screen && !hidden && chat && ANSWERING_AGENTS.has(agent ?? "")
        ? promptDialog(screen)
        : null,
    [waiting, screen, hidden, chat, agent],
  );
  const chatKnown = chat !== undefined;
  const [returning, setReturning] = useState(false);
  useEffect(() => {
    if (!connected) {
      setReturning(true);
      return;
    }
    const timer = setTimeout(() => setReturning(false), chatKnown ? REDRAW_MS : REOPEN_MS);
    return () => clearTimeout(timer);
  }, [connected, chatKnown]);
  const held = useRef<Held | null>(null);
  const current = chat ?? listedChat;
  if (live && waiting && chat) held.current = { waiting, dialog: live, chat };
  else if (
    !shown ||
    hidden ||
    (connected && !returning) ||
    (current !== undefined && current !== held.current?.chat)
  )
    held.current = null;
  const dialog = live ?? held.current?.dialog ?? null;

  // The question, not the screen: the highlight moving or a box ticked while an answer is typed
  // doesn't make it a new question to arm or answer again.
  const key = dialog ? dialogQuestion(dialog) : null;
  // A dialog's choices take taps a moment after it appears, so a tap meant for what was there
  // before can't land on it.
  const [armed, setArmed] = useState<string | null>(null);
  // The dialog answered from here, so it takes no second answer while it is still on screen.
  const [answered, setAnswered] = useState<{ key: string; pending: boolean } | null>(null);
  useEffect(() => {
    // Once a dialog is gone, the same one coming back is a new question: it arms again.
    setArmed(null);
    if (key === null) {
      setAnswered(null);
      return;
    }
    const timer = setTimeout(() => setArmed(key), ANSWER_ARM_MS);
    return () => clearTimeout(timer);
  }, [key]);
  // Still there after a reconnect, it can be answered again; not while an answer is on its way.
  useEffect(() => {
    if (!connected) setAnswered((now) => (now?.pending ? now : null));
  }, [connected]);
  const isAnswered = key !== null && answered?.key === key;
  const answerable = live !== null && connected && armed === key && !isAnswered;

  const answer = (choice: PromptAnswer) => {
    if (!live || !chat || !answerable || key === null) return;
    const c = connectionManager.get(fp);
    if (!c?.online) {
      toast("Not sent: your computer isn’t connected.");
      return;
    }
    const mine = { key, pending: true };
    const settle = (next: typeof mine | null) => setAnswered((now) => (now === mine ? next : now));
    setAnswered(mine);
    void fireInput(
      c,
      {
        type: "input.answer",
        reqId: c.newReqId(),
        sessionId,
        answer: choice,
        expect: { chat, prompt: live.key },
      },
      pendingInputHooks(fp, sessionId),
    ).then((outcome) => {
      const result = receiptFromOutcome("", outcome, agent);
      if (result.state === "refused" || result.state === "unknown") toast(result.text);
      // Nothing was typed, or the connection dropped first: the question, if the computer still
      // shows it, can be answered again. The computer refuses an answer to one that has gone.
      const again = result.state === "refused" || outcome === INPUT_DELIVERY_UNKNOWN;
      settle(again ? null : { key, pending: false });
    });
  };

  const sending = isAnswered && answered?.pending === true;
  const sendingShown = useLasting(sending, SENDING_SHOWN_MS);
  const unconfirmed = useLasting(sending, UNCONFIRMED_MS);
  const status =
    dialog === null
      ? null
      : unconfirmed
        ? "Your computer hasn’t confirmed this answer yet."
        : sendingShown
          ? "Sending your answer…"
          : pauseShown
            ? "Waiting for your computer. You can answer once it’s back."
            : null;

  return {
    waiting: waiting && (live || !held.current) ? waiting : (held.current?.waiting ?? waiting),
    dialog,
    answerable,
    answer,
    status,
  };
}
