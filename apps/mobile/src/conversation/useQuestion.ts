import {
  dialogQuestion,
  lineText,
  type PromptAnswer,
  type PromptDialog,
  type PromptScreen,
  promptDialog,
} from "@shellbell/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { fireInput, INPUT_DELIVERY_UNKNOWN } from "../input/fireInput";
import { connectionManager } from "../net/manager";
import { pendingInputHooks } from "../store/connections";
import { announce } from "../ui/announce";
import { useLasting } from "../ui/useLasting";
import { receiptFromOutcome } from "./receipt";
import { useAskedScreen } from "./useAskedScreen";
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
/** A question still there this long after its answer arrived was not answered by it. */
const ANSWER_TAKEN_MS = 5000;

interface Held {
  readonly waiting: AgentWaiting;
  readonly dialog: PromptDialog;
  readonly chat: string;
  readonly agent: string | undefined;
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
  waiting: seen,
  unsure = false,
  screen: own,
  fresh: ownFresh,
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
  /** It was seen only in rows kept from before: the computer is asked, and its word decides. */
  unsure?: boolean;
  screen: PromptScreen | undefined;
  /** The screen is the terminal's own right now, not rows kept from before it paused. */
  fresh: boolean;
  /** Something private may be on the terminal, so nothing is read from it or kept. */
  hidden: boolean;
  /** The chat input goes to; none while it is still being opened. */
  chat: string | undefined;
  /** The chat the session list names, known before `chat` is; null when it says there is none. */
  listedChat: string | null | undefined;
  connected: boolean;
  /** The screen already says that the connection is paused. */
  pauseShown: boolean;
  toast: (message: string) => void;
}) {
  // Until the phone's own terminal is drawn, the question comes from the computer's reading of it.
  // Live is not yet drawn: its rows can be missing or blank for a moment, and letting go of the
  // computer's reading then would switch the choices off under the owner's finger.
  const readable = ownFresh && own !== undefined && own.lines.some((line) => lineText(line).trim());
  const settled = useLasting(readable, REDRAW_MS);
  const drawn = readable && (settled || (!hidden && promptDialog(own) !== null));
  const { screen: asked, idle } = useAskedScreen(
    fp,
    sessionId,
    shown &&
      connected &&
      !drawn &&
      !hidden &&
      chat !== undefined &&
      ANSWERING_AGENTS.has(agent ?? ""),
    seen !== null,
  );
  const waiting = unsure && idle ? null : seen;
  // The computer saying that no question is there settles it, unless the phone's own terminal
  // reads one now: a screen kept from before the terminal started says nothing against it.
  const screen = asked ?? (readable || asked === undefined ? own : undefined);
  const fresh = readable || asked !== undefined;
  const live = useMemo(
    () =>
      waiting && screen && fresh && !hidden && chat && ANSWERING_AGENTS.has(agent ?? "")
        ? promptDialog(screen)
        : null,
    [waiting, screen, fresh, hidden, chat, agent],
  );
  // Whether the screen and chat can be trusted to say that the question has gone. After a pause
  // they come back one by one, so until then, and a moment longer, the last question stays.
  const sure = connected && fresh && chat !== undefined;
  const showing = live !== null;
  const [steady, setSteady] = useState(false);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!sure) setSteady(false);
    if (!connected || sure) setExpired(false);
    if (!connected) return;
    const timer = setTimeout(
      () => (sure ? setSteady(true) : setExpired(true)),
      sure ? (showing ? 0 : REDRAW_MS) : REOPEN_MS,
    );
    return () => clearTimeout(timer);
  }, [connected, sure, showing]);
  const held = useRef<Held | null>(null);
  const current = chat ?? listedChat;
  if (live && waiting && chat) held.current = { waiting, dialog: live, chat, agent };
  else if (
    !shown ||
    hidden ||
    (sure ? steady : expired) ||
    held.current?.agent !== agent ||
    (current !== undefined && current !== held.current?.chat)
  )
    held.current = null;
  const dialog = live ?? held.current?.dialog ?? null;

  // Just opened, the terminal and the chat arrive after the news that the agent waits.
  const loading =
    dialog === null &&
    waiting !== null &&
    !hidden &&
    connected &&
    ANSWERING_AGENTS.has(agent ?? "") &&
    !(sure ? steady : expired);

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
      setAnswered((now) => (now?.pending ? now : null));
      return;
    }
    const timer = setTimeout(() => setArmed(key), ANSWER_ARM_MS);
    return () => clearTimeout(timer);
  }, [key]);
  // Still there after a reconnect, it can be answered again; not while an answer is on its way.
  useEffect(() => {
    if (!connected) setAnswered((now) => (now?.pending ? now : null));
  }, [connected]);
  // Esc can close only a field of the dialog, and a prompt can ignore a key: never locked for good.
  useEffect(() => {
    if (!answered || answered.pending) return;
    const timer = setTimeout(
      () => setAnswered((now) => (now === answered ? null : now)),
      ANSWER_TAKEN_MS,
    );
    return () => clearTimeout(timer);
  }, [answered]);
  const isAnswered = key !== null && answered?.key === key;
  const answerable = live !== null && connected && armed === key && !isAnswered;

  // Two taps can land before the first one's render turns the choices off. Kept by question: one
  // answer that never settles must not lock the next question.
  const inFlight = useRef<string | null>(null);
  const answer = (choice: PromptAnswer) => {
    if (!live || !chat || !answerable || key === null || inFlight.current === key) return;
    const c = connectionManager.get(fp);
    if (!c?.online) {
      toast("Not sent: your computer isn’t connected.");
      return;
    }
    const mine = { key, pending: true };
    const settle = (next: typeof mine | null) => setAnswered((now) => (now === mine ? next : now));
    setAnswered(mine);
    inFlight.current = key;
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
      if (inFlight.current === key) inFlight.current = null;
      const result = receiptFromOutcome("", outcome, agent);
      if (result.state === "refused" || result.state === "unknown") toast(result.text);
      // On screen the card gives way to the agent at work, which a screen reader can't see.
      else if (result.state === "sent") announce("Answer sent");
      // Nothing was typed, or the connection dropped first: the question, if the computer still
      // shows it, can be answered again. The computer refuses an answer to one that has gone.
      const again = result.state === "refused" || outcome === INPUT_DELIVERY_UNKNOWN;
      settle(again ? null : { key, pending: false });
    });
  };

  const sending = isAnswered && answered?.pending === true;
  const sendingShown = useLasting(sending, SENDING_SHOWN_MS);
  const unconfirmed = useLasting(sending, UNCONFIRMED_MS);
  // Between a pause and the first new screen, the choices are off with nothing else saying why.
  const reopening = useLasting(dialog !== null && !showing);
  const status =
    dialog === null
      ? null
      : unconfirmed
        ? "Your computer hasn’t confirmed this answer yet."
        : sendingShown
          ? "Sending your answer…"
          : pauseShown || reopening
            ? "You can answer once you’re connected again."
            : null;

  return {
    // The question's words come from the screen too, so a private one shows none of them.
    waiting: hidden
      ? waiting && { ...waiting, question: null }
      : live
        ? waiting
        : (held.current?.waiting ?? waiting),
    dialog,
    loading,
    answerable,
    answer,
    status,
  };
}
