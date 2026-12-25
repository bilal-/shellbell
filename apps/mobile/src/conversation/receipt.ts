import { CONVERSATION_LIMITS, type ConversationQueued } from "@shellbell/protocol";
import { agentName } from "../input/agentPrompt";
import { INPUT_DELIVERY_UNKNOWN, INPUT_NOT_SENT } from "../input/fireInput";
import { NOT_SENT_TOAST } from "../net/toasts";

/** How long a confirmed send says "Sent" before it fades (owner decision D2). */
export const RECEIPT_SENT_FADE_MS = 5000;

/**
 * How long a confirmed send to a busy agent waits for its message to show, in the chat or in its
 * queue, before "Sent" shows anyway.
 */
export const RECEIPT_LAND_GRACE_MS = 4000;
/**
 * The longest "Sent" waits for its message at all, queued or not: past this it shows anyway, so
 * a message the agent holds or never shows can't keep it hidden.
 */
export const RECEIPT_WAIT_MAX_MS = 120_000;

/** The message a receipt is for, so "Sent" can wait to show under it rather than an older one. */
export interface SentMessage {
  readonly text: string;
  /** The chat's last row when it was sent: the message lands after it. */
  readonly after: string | null;
  /** The agent was working, so the message is likely queued before it lands. */
  readonly busy: boolean;
  /** Messages already queued with the same words when it was sent, which aren't this one. */
  readonly queued?: number;
}

/**
 * What a send keeps to find its message in the chat later. A secret keeps nothing: its text
 * must not outlive the Secret input it was typed in.
 */
export function sentMessage(
  text: string,
  context: {
    secret?: boolean;
    after: string | null;
    busy: boolean;
    queued: readonly Readonly<ConversationQueued>[] | undefined;
  },
): SentMessage | undefined {
  if (context.secret) return undefined;
  const queued = context.queued?.filter((item) => sameQueued(text, item));
  return { text, after: context.after, busy: context.busy, queued: queued?.length ?? 0 };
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
  if (outcome === INPUT_NOT_SENT) return localRefusal(id, NOT_SENT_TOAST);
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

const spaced = (text: string) => text.replace(/\s+/g, " ").trim();
/**
 * The same message: the same words, or the start the computer kept of a long one, when it says
 * it cut it (`cut`, or a closing `…` it added). A whole message that only starts the same, such
 * as a longer follow-up typed on the computer, is another message.
 */
export function sameMessage(sent: string, seen: string, cut = false): boolean {
  const a = spaced(sent);
  const b = spaced(seen);
  if (!a || !b) return false;
  if (a === b) return true;
  const start = b.endsWith("…") ? b.slice(0, -1).trimEnd() : cut ? b : null;
  return start !== null && start.length >= 40 && a.length > start.length && a.startsWith(start);
}

/** A queued message as the computer shows it: a long one cut at its limit, with no mark. */
function sameQueued(sent: string, item: Readonly<ConversationQueued>): boolean {
  if (!item.text) return false;
  return sameMessage(sent, item.text, [...item.text].length >= CONVERSATION_LIMITS.queuedChars);
}

export interface ReceiptChat {
  queued: readonly Readonly<ConversationQueued>[] | undefined;
  entries: readonly {
    readonly id: string;
    readonly kind: string;
    readonly text: string;
    readonly truncated?: boolean;
  }[];
  /** `RECEIPT_LAND_GRACE_MS` has passed since the computer confirmed it. */
  graceOver: boolean;
  /** `RECEIPT_WAIT_MAX_MS` has passed since the computer confirmed it. */
  waitOver?: boolean;
}

/**
 * Where a confirmed send's "Sent" shows. Once its message lands in the chat, under it (`under`),
 * even when newer messages follow. Until then it waits (`held`) rather than show under an older
 * message: while its own copy is queued for the agent, and, for a busy agent, until
 * `graceOver`. A copy queued before it was sent can't be told from it, so that waits only until
 * `graceOver`, and nothing waits past `waitOver`. Other receipts show at once, at the end.
 */
export function receiptPlace(
  receipt: SendReceipt | null,
  chat: ReceiptChat,
): { held: boolean; under: string | null } {
  const shown = { held: false, under: null };
  const message = receipt?.state === "sent" ? receipt.message : undefined;
  if (!message) return shown;
  const anchor = message.after ? chat.entries.findIndex((entry) => entry.id === message.after) : -1;
  // Without its anchor on this page, only the latest rows can be it, and only maybe.
  const known = message.after === null || anchor >= 0;
  const recent = known ? chat.entries.slice(anchor + 1) : chat.entries.slice(-5);
  // Copies queued before it land first: its own is the one after them.
  const landed = recent.filter(
    (entry) => entry.kind === "user" && sameMessage(message.text, entry.text, entry.truncated),
  )[message.queued ?? 0];
  if (landed) return { held: false, under: known ? landed.id : null };
  if (chat.waitOver) return shown;
  const copies = chat.queued?.filter((item) => sameQueued(message.text, item)).length ?? 0;
  if (copies > (message.queued ?? 0)) return { held: true, under: null };
  if ((copies > 0 || message.busy) && !chat.graceOver) return { held: true, under: null };
  return shown;
}

/** Whether "Sent" waits for its message rather than showing yet; see `receiptPlace`. */
export function receiptHeld(receipt: SendReceipt | null, chat: ReceiptChat): boolean {
  return receiptPlace(receipt, chat).held;
}
