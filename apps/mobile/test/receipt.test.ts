import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/net/connection", () => ({
  DeliveryUnknownError: class extends Error {},
  NotSentError: class extends Error {},
}));

const { INPUT_DELIVERY_UNKNOWN, INPUT_NOT_SENT, withDeliveryTimeout } = await import(
  "../src/input/fireInput"
);
const {
  receiptFromOutcome,
  receiptHeld,
  receiptPlace,
  refusalText,
  sentMessage,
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

  it("says a send the phone refused was not sent, not that it may have arrived", () => {
    const receipt = receiptFromOutcome("r1", INPUT_NOT_SENT, "codex");
    expect(receipt.state).toBe("refused");
    expect(receipt.text).toMatch(/^Not sent/);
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

  it("matches a whole message exactly, and a start only where the computer cut it", () => {
    const mine = "Please re-run the integration suite on the staging box";
    // A longer follow-up typed on the computer isn't the phone's message.
    expect(sameMessage(mine, `${mine} and then deploy`)).toBe(false);
    // Nor is a shorter message the phone's longer one starts with.
    expect(sameMessage(`${mine} and then deploy`, mine)).toBe(false);
    // Cut by the computer: marked with … or flagged on the entry.
    expect(sameMessage(`${mine} and then deploy`, `${mine}…`)).toBe(true);
    expect(sameMessage(`${mine} and then deploy`, mine, true)).toBe(true);
    // Must not fire: the cut start of a different message.
    expect(sameMessage(mine, `${mine} and …`)).toBe(false);
  });

  it("shows Sent once its message lands, though a copy is still queued", () => {
    const landed = [older, { id: "e2", kind: "user", text: "hello there" }];
    expect(receiptHeld(sent, chat({ entries: landed, queued: [{ text: "hello there" }] }))).toBe(
      false,
    );
  });

  it("doesn't wait on a copy that was queued before it was sent, past the short wait", () => {
    const busyCopy = settleReceipt(
      sendingReceipt("r1", { ...message, queued: 1 }),
      receiptFromOutcome("r1", { ok: true }, "claude"),
    );
    const one = [{ text: "hello there" }];
    expect(receiptHeld(busyCopy, chat({ queued: one }))).toBe(true);
    expect(receiptHeld(busyCopy, chat({ queued: one, graceOver: true }))).toBe(false);
    // Its own copy queued too: it waits while it's queued.
    const two = [...one, ...one];
    expect(receiptHeld(busyCopy, chat({ queued: two, graceOver: true }))).toBe(true);
  });

  it("never waits past the longest wait", () => {
    expect(
      receiptHeld(
        sent,
        chat({ queued: [{ text: "hello there" }], graceOver: true, waitOver: true }),
      ),
    ).toBe(false);
  });

  it("says which row Sent belongs under once its message lands", () => {
    const landed = [
      older,
      { id: "e2", kind: "user", text: "hello there" },
      { id: "e3", kind: "user", text: "typed on the computer just after" },
    ];
    expect(receiptPlace(sent, chat({ entries: landed }))).toEqual({ held: false, under: "e2" });
    expect(receiptPlace(sent, chat({ graceOver: true }))).toEqual({ held: false, under: null });
  });

  it("matches a long message's queued start, which the computer cuts without a mark", () => {
    const long = "x".repeat(600);
    expect(
      receiptHeld(
        sent && { ...sent, message: { ...message, text: long } },
        chat({
          queued: [{ text: "x".repeat(500) }],
          graceOver: true,
        }),
      ),
    ).toBe(true);
  });

  it("keeps a closing … of the owner's own as part of a whole message", () => {
    expect(sameMessage("wait…", "wait")).toBe(false);
    expect(sameMessage("wait…", "wait…")).toBe(true);
  });

  it("finds its own copy, after the ones queued before it, as they land", () => {
    const behind = settleReceipt(
      sendingReceipt("r1", { ...message, queued: 1 }),
      receiptFromOutcome("r1", { ok: true }, "claude"),
    );
    const first = { id: "e2", kind: "user", text: "hello there" };
    // The earlier copy lands while the phone's is still queued: not this one's.
    expect(
      receiptPlace(behind, chat({ entries: [older, first], queued: [{ text: "hello there" }] })),
    ).toEqual({ held: true, under: null });
    const mine = { id: "e3", kind: "user", text: "hello there" };
    expect(receiptPlace(behind, chat({ entries: [older, first, mine] }))).toEqual({
      held: false,
      under: "e3",
    });
  });

  it("keeps no text of a secret send", () => {
    expect(sentMessage("hunter2", { secret: true, after: "e1", busy: true, queued: [] })).toBe(
      undefined,
    );
    expect(
      sentMessage("hello", { after: "e1", busy: true, queued: [{ text: "hello" }, { text: "x" }] }),
    ).toEqual({ text: "hello", after: "e1", busy: true, queued: 1 });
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
