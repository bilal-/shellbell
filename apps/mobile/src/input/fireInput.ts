import type { InnerMessageLoose } from "@shellbell/protocol";
import { DeliveryUnknownError, NotSentError } from "../net/connection";
import { LOST_INPUT_TOAST, NOT_SENT_TOAST } from "../net/toasts";

export const INPUT_DELIVERY_UNKNOWN = "delivery-unknown";
/** The phone refused the send, so none of it reached the computer. */
export const INPUT_NOT_SENT = "not-sent";
/** Why a send didn't leave the phone, said the same wherever input is sent. */
export const NOT_SENT_PAUSED = "Not sent while the connection is paused. Your draft is still here.";
export const NOT_SENT_OFFLINE =
  "Not sent: your computer isn’t connected. Your draft is still here.";
export type ComposedInputResult = boolean | typeof INPUT_DELIVERY_UNKNOWN | typeof INPUT_NOT_SENT;

export interface FireHooks {
  track: (reqId: string) => void;
  untrack: (reqId: string, toast?: string) => void;
}

export interface RequestingConn {
  status: string;
  request: (msg: InnerMessageLoose & { reqId: string }) => Promise<unknown>;
}

/**
 * Sends input and resolves with its ack, `INPUT_NOT_SENT` when the phone refused it, or
 * `INPUT_DELIVERY_UNKNOWN` when the route dropped before the ack. The entry in `pendingInputs` is
 * made only while online and always cleared on failure, which is also always said in a toast.
 */
export function fireInput(
  conn: RequestingConn,
  msg: InnerMessageLoose & { reqId: string },
  hooks: FireHooks,
): Promise<unknown> {
  if (conn.status === "online") hooks.track(msg.reqId);
  return conn.request(msg).catch((e: unknown) => {
    if (e instanceof NotSentError) {
      hooks.untrack(msg.reqId, NOT_SENT_TOAST);
      return INPUT_NOT_SENT;
    }
    if (e instanceof DeliveryUnknownError) {
      hooks.untrack(msg.reqId, LOST_INPUT_TOAST);
      return INPUT_DELIVERY_UNKNOWN;
    }
    hooks.untrack(msg.reqId);
  });
}

/** How long a composed send waits for its ack before saying the outcome is unknown. */
export const DELIVERY_TIMEOUT_MS = 10_000;

/**
 * Resolves with the outcome, or `INPUT_DELIVERY_UNKNOWN` once `ms` pass without one. The request
 * itself is never cancelled: an ack that arrives later goes to `onLate`, and a retry with the same
 * request ID joins it rather than running the input twice.
 */
export function withDeliveryTimeout<T>(
  pending: Promise<T>,
  onLate: (outcome: T | undefined) => void,
  ms = DELIVERY_TIMEOUT_MS,
): Promise<T | undefined | typeof INPUT_DELIVERY_UNKNOWN> {
  return new Promise((resolve) => {
    let waited = false;
    const timer = setTimeout(() => {
      waited = true;
      resolve(INPUT_DELIVERY_UNKNOWN);
    }, ms);
    const settle = (outcome: T | undefined) => {
      if (waited) onLate(outcome);
      else {
        clearTimeout(timer);
        resolve(outcome);
      }
    };
    pending.then(settle, () => settle(undefined));
  });
}
