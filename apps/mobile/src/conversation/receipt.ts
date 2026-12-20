import type { ConversationQueued } from "@shellbell/protocol";
import { agentName } from "../input/agentPrompt";
import { INPUT_DELIVERY_UNKNOWN } from "../input/fireInput";

/** How long a confirmed send says "Sent" before it fades (owner decision D2). */
export const RECEIPT_SENT_FADE_MS = 5000;

/**
 * How long a confirmed send to a busy agent waits for its message to show, in the chat or in its
 * queue, before "Sent" shows anyway.
 */
export const RECEIPT_LAND_GRACE_MS = 4000;

/** The message a receipt is for, so "Sent" can wait to show under it rather than an older one. */
export interface SentMessage {
  readonly text: string;
  /** The chat's last row when it was sent: the message lands after it. */
  readonly after: string | null;
  /** The agent was working, so the message is likely queued before it lands. */
  readonly busy: boolean;
}

/** The latest send from Chat: one receipt. */
export interface SendReceipt {
  /** The request ID, so only this send's outcome may change it. */
  readonly id: string;
  readonly state: "sending" | "sent" | "refused" | "unknown";
  readonly text: string;
  readonly message?: SentMessage;
}

function who(agent: string | undefined): string {
  return agentName(agent) ?? "the agent";
}

function possessive(agent: string | undefined): string {
  const name = agentName(agent);
  return name ? `${name}’s` : "The agent’s";
}

/** Not sure it arrived: never retried by itself, and the draft stays for a deliberate retry. */
export function unknownText(agent: string | undefined): string {
  return `Not sure this reached ${who(agent)}. Check the chat before sending again.`;
}

/** What a refusal from the computer means, in plain words. The draft always stays. */
export function refusalText(error: string | undefined, agent: string | undefined): string {
  switch (error) {
    case "busy":
      return "Your computer is still busy with earlier input. Try again in a moment.";
    case "conversation-changed":
      return `${possessive(agent)} conversation changed. Check it before sending again.`;
    case "waiting-for-you": {
      const name = agentName(agent);
      return `${name ?? "The agent"} is waiting for you. Answer its question first.`;
    }
    case "prompt-changed":
      return "The question changed before your answer arrived. Nothing was sent.";
    // The computer couldn't make its checks in time: its proof or its screen read didn't come.
    case "unchecked":
      return `Couldn’t check on ${who(agent)} just now. Try again.`;
    case "session-gone":
      return "This session has ended on your computer.";
    case "unsupported":
      return "This terminal doesn’t take typed input from the phone.";
    case "delivery-unknown":
      return unknownText(agent);
    default:
      return "Not delivered. Your draft is still here.";
  }
}

export function sendingReceipt(id: string, message?: SentMessage): SendReceipt {
  return { id, state: "sending", text: "Sending…", ...(message && { message }) };
}

/** A send the phone couldn't even start, with the reason it gives itself. */
export function localRefusal(id: string, reason: string): SendReceipt {
  return { id, state: "refused", text: reason };
}

/**
 * The receipt for what came back: an ack, the unknown marker (a lost route or the 10 s wait),
 * or anything else, which is treated as not delivered.
 */
export function receiptFromOutcome(
  id: string,
  outcome: unknown,
  agent: string | undefined,
): SendReceipt {
  if (outcome === INPUT_DELIVERY_UNKNOWN) return { id, state: "unknown", text: unknownText(agent) };
  if (typeof outcome === "object" && outcome !== null && "ok" in outcome) {
    if (outcome.ok === true) return { id, state: "sent", text: `Sent to ${who(agent)}` };
    const error = "error" in outcome && typeof outcome.error === "string" ? outcome.error : "";
    if (error === "delivery-unknown") return { id, state: "unknown", text: unknownText(agent) };
    return { id, state: "refused", text: refusalText(error, agent) };
  }
  return { id, state: "refused", text: refusalText(undefined, agent) };
}

/** A later outcome only changes the receipt of the send it belongs to, which keeps its message. */
export function settleReceipt(current: SendReceipt | null, next: SendReceipt): SendReceipt | null {
  if (current?.id !== next.id) return current;
  return current.message && !next.message ? { ...next, message: current.message } : next;
}

const folded = (text: string) => text.replace(/\s+/g, " ").trim().replace(/…$/, "").trimEnd();
/** The same message, allowing for the computer keeping only the start of a long one. */
export function sameMessage(sent: string, seen: string): boolean {
  const a = folded(sent);
  const b = folded(seen);
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 40 && long.startsWith(short);
}

/**
 * Whether a confirmed send's "Sent" waits rather than showing under an older message: while
 * its message is queued for the agent, and, for a busy agent, until it lands in the chat or
 * `graceOver` (see `RECEIPT_LAND_GRACE_MS`). Other receipts show at once.
 */
export function receiptHeld(
  receipt: SendReceipt | null,
  chat: {
    queued: readonly Readonly<ConversationQueued>[] | undefined;
    entries: readonly { readonly id: string; readonly kind: string; readonly text: string }[];
    graceOver: boolean;
  },
): boolean {
  const message = receipt?.state === "sent" ? receipt.message : undefined;
  if (!message) return false;
  if (chat.queued?.some((item) => !!item.text && sameMessage(message.text, item.text))) return true;
  if (!message.busy || chat.graceOver) return false;
  const anchor = message.after ? chat.entries.findIndex((entry) => entry.id === message.after) : -1;
  // Without its anchor on this page, only the latest rows can be it.
  const recent = anchor >= 0 ? chat.entries.slice(anchor + 1) : chat.entries.slice(-5);
  return !recent.some((entry) => entry.kind === "user" && sameMessage(message.text, entry.text));
}
