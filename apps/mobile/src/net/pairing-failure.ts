import { DEVICE } from "../util/device-word";
import { PairingError } from "./pairing";

/**
 * What the pair screen does next after a problem. `retry` reuses the scanned code, `save`
 * saves an approved pairing again without a new request, `open` goes to the computer already
 * paired, `camera` restarts the camera, and `rescan` returns to scanning.
 */
export type PairingAction = "rescan" | "retry" | "save" | "open" | "camera";

export interface PairingFailure {
  readonly title: string;
  readonly body?: string;
  readonly action: PairingAction;
  readonly label: string;
}

/** How many times one scanned code may be tried again before only a new code is offered. */
export const PAIRING_RETRIES = 2;

const NEW_CODE =
  "On your computer, open Shellbell and choose Pair Device, or run “shellbell pair” in Terminal. Then scan the new code.";
const NOT_ACTIVE: PairingFailure = {
  title: "This code is no longer active",
  body: NEW_CODE,
  action: "rescan",
  label: "Scan new code",
};
/**
 * After the request reached the computer it may still show it, and a retry would race it. The
 * title says what ended the wait.
 */
const stillAsking = (title: string): PairingFailure => ({
  title,
  body: `If your computer still asks to approve this ${DEVICE}, decline it there. If it already lists this ${DEVICE}, remove it there. Then scan a new code.`,
  action: "rescan",
  label: "Scan new code",
});

export const ALREADY_PAIRED: PairingFailure = {
  title: "You already paired this computer",
  action: "open",
  label: "Open it",
};
export const SAVE_FAILED: PairingFailure = {
  title: "Couldn't save this computer",
  body: `Your computer approved this ${DEVICE}. Saving again doesn't send a new request.`,
  action: "save",
  label: "Try saving again",
};
/** Before anything is asked of the computer: nothing there to undo. */
export const STORAGE_UNREADABLE: PairingFailure = {
  title: `Couldn't read this ${DEVICE}'s saved computers`,
  body: "Nothing was sent to your computer. Close Shellbell and open it again, then scan the code.",
  action: "rescan",
  label: "Try again",
};
export const CAMERA_FAILED: PairingFailure = {
  title: "The camera couldn't start",
  body: "Another app may be using the camera. Close it, then try again.",
  action: "camera",
  label: "Try again",
};

const NOT_CONNECTED = "Your computer isn't connected to Shellbell right now";

/** The one fitting next step for a failed pairing attempt. `tries` counts retries of this code. */
export function pairingFailure(error: unknown, tries: number): PairingFailure {
  const code = error instanceof PairingError ? error.code : "relay";
  const sent = error instanceof PairingError && error.sent;
  switch (code) {
    case "bad-code":
    case "no-window":
    case "expired":
    case "bad-qr":
      return NOT_ACTIVE;
    case "no-agent":
      // The computer may have restarted and let the code go: after a few tries, a new one.
      return tries < PAIRING_RETRIES
        ? {
            title: NOT_CONNECTED,
            body: "Check that Shellbell is running on your computer. This code works again until it expires, unless the computer restarts.",
            action: "retry",
            label: "Try again",
          }
        : {
            title: NOT_CONNECTED,
            body: "Check that Shellbell is running on your computer, then make a new code there and scan it.",
            action: "rescan",
            label: "Scan new code",
          };
    case "relay":
    case "timeout":
      if (sent)
        return stillAsking(
          code === "timeout"
            ? "No answer arrived from your computer in time"
            : "The connection dropped while waiting for your computer",
        );
      // Nothing reached the computer, so the code is as good as it was: no count against it,
      // however long this phone takes to get its signal back.
      return {
        title: "Couldn't connect to Shellbell",
        body: `Check this ${DEVICE}'s internet connection.`,
        action: "retry",
        label: "Try again",
      };
    case "too-many":
      return {
        title: "Your computer can't take this request right now",
        body: "Decline any waiting request on your computer, or remove a device you no longer use there.",
        action: "rescan",
        label: "Scan again",
      };
    case "unfinished":
      return {
        title: "Pairing didn't finish",
        body: `Remove this ${DEVICE} on your computer if it's listed there, then scan a new code.`,
        action: "rescan",
        label: "Scan new code",
      };
    case "rate-limited":
      return {
        title: "Too many attempts",
        body: "Wait a minute, then scan a new code.",
        action: "rescan",
        label: "Scan new code",
      };
    case "declined":
      return { title: "Pairing wasn't approved", action: "rescan", label: "Scan again" };
    case "cancelled":
      // Stopped before anything reached the computer: nothing to undo there, and the code is unused.
      if (!sent)
        return {
          title: "Stopped",
          body: "Nothing was sent to your computer.",
          action: "retry",
          label: "Try again",
        };
      return {
        title: `Stopped waiting on this ${DEVICE}`,
        body: `Decline the request on your computer. If you already approved it, remove this ${DEVICE} there before pairing again.`,
        action: "rescan",
        label: "Scan again",
      };
  }
}
