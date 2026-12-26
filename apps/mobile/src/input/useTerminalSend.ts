import { useState } from "react";
import {
  localRefusal,
  receiptFromOutcome,
  refusalText,
  type SendReceipt,
  sendingReceipt,
  sentMessage,
  settleReceipt,
} from "../conversation/receipt";
import { connectionManager } from "../net/manager";
import type { MobileConversationSnapshot } from "../net/mobile-conversation";
import { pendingInputHooks } from "../store/connections";
import {
  type ComposedInputResult,
  fireInput,
  INPUT_DELIVERY_UNKNOWN,
  INPUT_NOT_SENT,
  NOT_SENT_OFFLINE,
  NOT_SENT_PAUSED,
  withDeliveryTimeout,
} from "./fireInput";
import { inputTextExceedsLimit, lineExceedsLimit } from "./limits";

/** The chat a message is sent from. */
export interface ChatOnScreen {
  /** The conversation the computer checks the message against; null while none is found. */
  readonly id: string | null | undefined;
  readonly snapshot: Readonly<MobileConversationSnapshot> | undefined;
  /** The agent is working, so a message may be queued before it lands. */
  readonly busy: boolean;
}

export interface SubmitOptions {
  /** Typed in Secret input, so its text must not be kept anywhere after sending. */
  secret?: true;
  /** The outcome was unknown after 10 s, and then the computer said whether it was accepted. */
  onLateOutcome?: (accepted: boolean) => void;
}

/**
 * How one session's screen sends typed input: raw keys, a draft completed with Tab, and whole
 * lines. Each says in plain words why something didn't go, in Chat as a receipt under the
 * conversation and in Terminal as a toast.
 */
export function useTerminalSend({
  fp,
  sessionId,
  ready,
  terminalSupported,
  pasteSupported,
  agent,
  chat,
  toast,
}: {
  fp: string;
  sessionId: string;
  /** The computer takes input now. */
  ready: boolean;
  /** The terminal takes exact bytes; otherwise only whole lines. */
  terminalSupported: boolean;
  pasteSupported: boolean;
  /** The kind of coding agent running, for the words used about it. */
  agent: string | undefined;
  /** Null while the terminal is on screen. */
  chat: ChatOnScreen | null;
  toast: (message: string) => void;
}) {
  /** The latest send from Chat; a new send replaces it and a tap dismisses it. */
  const [receipt, setReceipt] = useState<SendReceipt | null>(null);

  /**
   * Sends terminal input, or says in plain words why the phone can't (an empty string when there
   * is simply nothing to send).
   */
  const fire = (
    data: string,
    {
      paste = false,
      submit = false,
      reqId: requestId,
      expectChat,
    }: {
      paste?: boolean;
      submit?: boolean;
      reqId?: string;
      /** The chat on screen, for input sent from Chat; the computer refuses it if it changed. */
      expectChat?: string;
    } = {},
  ): Promise<unknown> | string => {
    const c = connectionManager.get(fp);
    if (!data) return "";
    // A terminal that takes only whole lines gets the line, by the same rules.
    if (!terminalSupported && !submit)
      return "This terminal doesn’t take typed input from the phone.";
    if (!ready) return NOT_SENT_PAUSED;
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
    return fireInput(c, message, pendingInputHooks(fp, sessionId));
  };

  const sayRefusal = (outcome: unknown) => {
    const result = receiptFromOutcome("", outcome, agent);
    if (result.state === "refused") toast(result.text);
    return result;
  };

  /** Keys and pastes as they come; whether they were handed over. */
  const sendInput = (data: string, paste = false, submit = false): boolean => {
    const sent = fire(data, { paste, submit });
    if (typeof sent === "string") {
      if (sent) toast(sent);
      return false;
    }
    void sent.then(sayRefusal);
    return true;
  };

  /** Types a draft into the terminal's own line, and says whether it got there. */
  const typeDraft = async (data: string, reqId: string): Promise<ComposedInputResult> => {
    const sent = fire(data, { reqId });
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
   * refusal is a toast. After 10 s without an ack the outcome is unknown and the draft stays; a
   * late ack still updates the receipt, and tells the composer the draft was delivered after all.
   */
  const submitLine = async (
    text: string,
    reqId: string,
    options?: SubmitOptions,
  ): Promise<ComposedInputResult> => {
    const report = (next: SendReceipt) => {
      if (chat) setReceipt((current) => settleReceipt(current, next));
      else if (next.state === "refused") toast(next.text);
    };
    // Chat sends only into the conversation it shows; without a found chat there is none to name.
    const expectChat = chat?.id ?? undefined;
    if (chat) {
      // What was sent, so "Sent" can wait to show under it rather than under an older message.
      // Nothing of a secret's: its receipt says only how the send went.
      const message = sentMessage(text, {
        secret: options?.secret,
        after: chat.snapshot?.entries.at(-1)?.id ?? null,
        busy: chat.busy,
        queued: chat.snapshot?.queued,
      });
      setReceipt(sendingReceipt(reqId, message));
      if (!expectChat) {
        report(
          localRefusal(reqId, "Not sent: the chat is still opening. Your draft is still here."),
        );
        return INPUT_NOT_SENT;
      }
    }
    const sent = fire(terminalSupported ? text.replace(/\r?\n/g, "\r") : text, {
      paste: pasteSupported,
      submit: true,
      reqId,
      expectChat,
    });
    if (typeof sent === "string") {
      report(localRefusal(reqId, sent || refusalText(undefined, agent)));
      return INPUT_NOT_SENT;
    }
    const outcome = await withDeliveryTimeout(sent, (late) => {
      const result = receiptFromOutcome(reqId, late, agent);
      report(result);
      if (result.state !== "unknown") options?.onLateOutcome?.(result.state === "sent");
    });
    const result = receiptFromOutcome(reqId, outcome, agent);
    report(result);
    if (result.state === "unknown") return INPUT_DELIVERY_UNKNOWN;
    if (outcome === INPUT_NOT_SENT) return INPUT_NOT_SENT;
    return result.state === "sent";
  };

  return { receipt, setReceipt, sendInput, typeDraft, submitLine };
}
