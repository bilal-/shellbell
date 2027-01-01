import { describe, expect, it } from "vitest";
import { PairingError } from "../src/net/pairing";
import { CAMERA_FAILED, PAIRING_RETRIES, pairingFailure } from "../src/net/pairing-failure";

describe("pairing failures", () => {
  it("never counts against a code a try that sent nothing to the computer", () => {
    for (const code of ["relay", "timeout", "cancelled"] as const)
      expect(pairingFailure(new PairingError(code, false), PAIRING_RETRIES + 3)).toMatchObject({
        action: "retry",
        label: "Try again",
      });
    expect(pairingFailure(new Error("boom"), PAIRING_RETRIES).action).toBe("retry");
  });

  it("offers the same code again only before the request was sent, and a computer not there only twice", () => {
    for (const code of ["relay", "timeout"] as const) {
      expect(pairingFailure(new PairingError(code, false), 0).action).toBe("retry");
      expect(pairingFailure(new PairingError(code, true), 0).action).toBe("rescan");
    }
    expect(pairingFailure(new PairingError("no-agent"), PAIRING_RETRIES - 1).action).toBe("retry");
    expect(pairingFailure(new PairingError("no-agent"), PAIRING_RETRIES)).toMatchObject({
      action: "rescan",
      label: "Scan new code",
    });
  });

  it("asks for a new code whenever this one can't work again", () => {
    for (const code of ["bad-code", "no-window", "expired", "unfinished", "rate-limited"] as const)
      expect(pairingFailure(new PairingError(code), 0)).toMatchObject({
        action: "rescan",
        label: "Scan new code",
      });
  });

  it("treats an unexpected error as a relay problem before sending", () => {
    expect(pairingFailure(new Error("boom"), 0)).toMatchObject({
      title: "Couldn't connect to Shellbell",
      action: "retry",
    });
  });

  it("says what ended a wait for approval, and promises a spent code nothing", () => {
    expect(pairingFailure(new PairingError("timeout", true), 0).title).toBe(
      "No answer arrived from your computer in time",
    );
    expect(pairingFailure(new PairingError("relay", true), 0).title).toBe(
      "The connection dropped while waiting for your computer",
    );
    const offline = (tries: number) => pairingFailure(new PairingError("no-agent"), tries).body;
    expect(offline(0)).toContain("This code works again");
    expect(offline(PAIRING_RETRIES)).not.toContain("This code works again");
    expect(offline(PAIRING_RETRIES)).toContain("make a new code");
  });

  it("keeps the code when it was stopped before anything was sent", () => {
    expect(pairingFailure(new PairingError("cancelled", false), 0)).toMatchObject({
      title: "Stopped",
      action: "retry",
    });
    expect(pairingFailure(new PairingError("cancelled", true), 0)).toMatchObject({
      title: "Stopped waiting on this phone",
      action: "rescan",
    });
  });

  it("says what to try when the camera won't start, not only to try again", () => {
    expect(CAMERA_FAILED.body).toBe(
      "Another app may be using the camera. Close it, then try again.",
    );
  });
});
