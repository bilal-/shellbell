import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/net/connection", () => ({ DeliveryUnknownError: class extends Error {} }));

const { INPUT_DELIVERY_UNKNOWN, withDeliveryTimeout } = await import("../src/input/fireInput");
const {
  receiptFromOutcome,
  receiptHeld,
  refusalText,
  sameMessage,
  settleReceipt,
  sendingReceipt,
  unknownText,
} = await import("../src/conversation/receipt");

afterEach(() => {
  vi.useRealTimers();
});

describe("send receipt", () => {
  it("says Sending, then who it was sent to once the computer confirms", () => {
    expect(sendingReceipt("r1")).toEqual({ id: "r1", state: "sending", text: "Sending…" });
    expect(receiptFromOutcome("r1", { type: "ack", reqId: "r1", ok: true }, "claude")).toEqual({
      id: "r1",
      state: "sent",
      text: "Sent to Claude",
    });
    expect(receiptFromOutcome("r1", { ok: true }, undefined).text).toBe("Sent to the agent");
  });

  it("says why every refusal happened, in plain words", () => {
    const refused = (error?: string) =>
      receiptFromOutcome("r1", { ok: false, ...(error && { error }) }, "claude");
    expect(refused("conversation-changed")).toEqual({
      id: "r1",
      state: "refused",
      text: "Claude’s conversation changed. Check it before sending again.",
    });
    expect(refused("waiting-for-you").text).toBe(
      "Claude is waiting for you. Answer its question first.",
    );
    expect(refused("busy").text).toBe(
      "Your computer is still busy with earlier input. Try again in a moment.",
    );
    expect(refused("session-gone").text).toBe("This session has ended on your computer.");
    expect(refused("unchecked").text).toBe("Couldn’t check on Claude just now. Try again.");
    expect(refusalText("unchecked", undefined)).toBe(
      "Couldn’t check on the agent just now. Try again.",
    );
    expect(refused("unsupported").text).toBe(
      "This terminal doesn’t take typed input from the phone.",
    );
    for (const error of ["failed", "cancelled", "something new", undefined])
      expect(refused(error).text).toBe("Not delivered. Your draft is still here.");
    // A missing or odd outcome is not delivered, never sent.
    expect(receiptFromOutcome("r1", undefined, "claude").state).toBe("refused");
    expect(receiptFromOutcome("r1", null, "claude").state).toBe("refused");
    expect(refusalText("conversation-changed", undefined)).toBe(
      "The agent’s conversation changed. Check it before sending again.",
    );
  });

  it("keeps an unknown outcome unknown, from the phone or the computer", () => {
    const text = "Not sure this reached Codex. Check the chat before sending again.";
    expect(unknownText("codex")).toBe(text);
    expect(receiptFromOutcome("r1", INPUT_DELIVERY_UNKNOWN, "codex")).toEqual({
      id: "r1",
      state: "unknown",
      text,
    });
    expect(receiptFromOutcome("r1", { ok: false, error: "delivery-unknown" }, "codex").state).toBe(
      "unknown",
    );
  });

  it("lets only the latest send's outcome change the receipt", () => {
    const latest = sendingReceipt("r2");
    expect(settleReceipt(latest, receiptFromOutcome("r1", { ok: true }, "claude"))).toBe(latest);
    expect(settleReceipt(latest, receiptFromOutcome("r2", { ok: true }, "claude"))?.state).toBe(
      "sent",
    );
    // A dismissed receipt stays dismissed.
    expect(settleReceipt(null, receiptFromOutcome("r2", { ok: true }, "claude"))).toBeNull();
  });
});

describe("where Sent shows", () => {
  const message = { text: "hello there", after: "e1", busy: true };
  const sent = settleReceipt(
    sendingReceipt("r1", message),
    receiptFromOutcome("r1", { ok: true }, "claude"),
  );
  const older = { id: "e1", kind: "user", text: "hello there" };
  const chat = (over: object = {}) => ({ queued: [], entries: [older], graceOver: false, ...over });

  it("keeps the message through its outcome", () => {
    expect(sent?.message).toEqual(message);
  });

  it("waits while the message is queued, even after the wait for a busy agent", () => {
    expect(receiptHeld(sent, chat({ queued: [{ text: "hello  there" }], graceOver: true }))).toBe(
      true,
    );
  });

  it("waits for a busy agent until the message lands after the row it was sent under", () => {
    // The same words typed earlier on the computer are not this message.
    expect(receiptHeld(sent, chat())).toBe(true);
    const landed = [older, { id: "e2", kind: "user", text: "hello there" }];
    expect(receiptHeld(sent, chat({ entries: landed }))).toBe(false);
    expect(receiptHeld(sent, chat({ graceOver: true }))).toBe(false);
  });

  it("must not hold an idle agent's, a refused one, or one with nothing to match", () => {
    const idle = settleReceipt(
      sendingReceipt("r1", { ...message, busy: false }),
      receiptFromOutcome("r1", { ok: true }, "claude"),
    );
    expect(receiptHeld(idle, chat())).toBe(false);
    const refused = settleReceipt(
      sendingReceipt("r1", message),
      receiptFromOutcome("r1", { ok: false, error: "busy" }, "claude"),
    );
    expect(receiptHeld(refused, chat({ queued: [{ text: "hello there" }] }))).toBe(false);
    expect(receiptHeld(receiptFromOutcome("r1", { ok: true }, "claude"), chat())).toBe(false);
    // An attachment-only queued item or another message doesn't hold it.
    expect(
      receiptHeld(
        sent,
        chat({ queued: [{ attachment: true }, { text: "other" }], graceOver: true }),
      ),
    ).toBe(false);
  });

  it("matches the start the computer kept of a long message, but not a short prefix", () => {
    const long = `${"word ".repeat(150)}end`;
    expect(sameMessage(long, `${long.slice(0, 499)}…`)).toBe(true);
    expect(sameMessage("hello there", "hello")).toBe(false);
    expect(sameMessage("a\n b", "a b")).toBe(true);
  });
});

describe("waiting for an ack", () => {
  it("passes an outcome straight through when it arrives in time", async () => {
    vi.useFakeTimers();
    const onLate = vi.fn();
    const result = withDeliveryTimeout(Promise.resolve({ ok: true }), onLate);
    await expect(result).resolves.toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onLate).not.toHaveBeenCalled();
  });

  it("says unknown after 10 seconds without cancelling, and hands a late ack on", async () => {
    vi.useFakeTimers();
    let ack!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      ack = resolve;
    });
    const onLate = vi.fn();
    const result = withDeliveryTimeout(pending, onLate);
    const settled = vi.fn();
    void result.then(settled);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(INPUT_DELIVERY_UNKNOWN);
    ack({ ok: true });
    await vi.waitFor(() => expect(onLate).toHaveBeenCalledWith({ ok: true }));
  });

  it("treats a failed request as no outcome", async () => {
    await expect(withDeliveryTimeout(Promise.reject(new Error("x")), vi.fn())).resolves.toBe(
      undefined,
    );
  });
});
