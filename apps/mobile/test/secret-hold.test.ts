import { describe, expect, it } from "vitest";
import { SECRET_SETTLE_MS } from "../src/conversation/liveTail";
import { secretHoldOver } from "../src/conversation/useSecretHold";

describe("how long the screen stays private after a secret is sent", () => {
  const hold = { step: "call-1", at: 1000 };
  const settled = hold.at + SECRET_SETTLE_MS;

  it("holds while the same step runs, however long", () => {
    expect(secretHoldOver(hold, settled + 60_000, "call-1", false)).toBe(false);
  });
  it("ends once the step has changed or the turn has finished", () => {
    expect(secretHoldOver(hold, settled, "call-2", false)).toBe(true);
    expect(secretHoldOver(hold, settled, null, true)).toBe(true);
    expect(secretHoldOver({ step: null, at: 1000 }, settled, null, true)).toBe(true);
  });
  it("never ends before the echo has had time to arrive", () => {
    expect(secretHoldOver(hold, settled - 1, "call-2", true)).toBe(false);
    // A secret sent with no step running holds until the turn is known to be finished.
    expect(secretHoldOver({ step: null, at: 1000 }, settled + 60_000, null, false)).toBe(false);
  });
});
