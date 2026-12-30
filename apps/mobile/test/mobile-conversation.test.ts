import {
  CONVERSATION_LIMITS,
  type ConversationBatch,
  type ConversationMessage,
  type ConversationWireEntry,
  encodeCbor,
} from "@shellbell/protocol";
import { describe, expect, it } from "vitest";
import { type CarriedConversation, MobileConversation } from "../src/net/mobile-conversation";

const id = (value: string | number) => String(value).padStart(22, "0");
const SUB = id("subscription");
const GEN = id("generation");
const row = (value: number, text = `Message ${value}`) => ({
  id: id(value),
  kind: "assistant" as const,
  text,
});
const initial = (
  entries: ConversationWireEntry[] = [row(1)],
  overrides: Partial<ConversationBatch> = {},
): ConversationBatch => ({
  type: "conversation.batch",
  subscriptionId: SUB,
  generation: GEN,
  batchId: id("batch1"),
  baseRevision: 0,
  revision: 1,
  operation: "reset",
  entries,
  olderCursor: id("cursor"),
  history: "unloaded",
  ...overrides,
});
const patch = (
  base: number,
  anchor: string | null,
  entries: ConversationBatch["entries"],
  overrides: Partial<ConversationBatch> = {},
): ConversationBatch => ({
  type: "conversation.batch",
  subscriptionId: SUB,
  generation: GEN,
  batchId: id(`batch${base + 1}`),
  baseRevision: base,
  revision: base + 1,
  operation: "patch",
  anchor,
  entries,
  ...overrides,
});
/** Small limits, so eviction tests stay quick; the real ones are the protocol's. */
const LIMITS = { entries: 2000, bytes: 4_194_304 };
function fixture(carried?: CarriedConversation) {
  const frames: ConversationMessage[] = [];
  let next = 0;
  const state = { now: 0, send: (_message: ConversationMessage) => true };
  const view = new MobileConversation({
    subscriptionId: SUB,
    sessionId: "herdr:pane",
    limits: LIMITS,
    carried,
    now: () => state.now,
    newRequestId: () => id(`request${++next}`),
    send: (message) => {
      frames.push(message);
      return state.send(message);
    },
  });
  const receive = (message: unknown, bytes = encodeCbor(message).byteLength) =>
    view.receive(message, bytes);
  const clear = (name: string, reason: "changed" | "disabled" | "skipped" = "changed") =>
    receive({ type: "conversation.clear", subscriptionId: SUB, clearId: id(name), reason });
  expect(view.start()).toBe(true);
  return { view, state, frames, receive, clear };
}
const applied = (frames: ConversationMessage[]) =>
  frames.filter((frame) => frame.type === "conversation.applied");

describe("memory-only phone conversation", () => {
  it("applies bounded range edits without replacing the latest retained messages", () => {
    const f = fixture();
    f.receive(initial([row(1), row(2), row(3)]));
    expect(f.receive(patch(1, null, [row(1, "Updated")], { after: id(2) }))).toBe(true);
    expect(f.view.snapshot.entries.map((entry) => entry.text)).toEqual([
      "Updated",
      "Message 2",
      "Message 3",
    ]);
    expect(f.receive(patch(2, id(1), [row(4)], { after: id(2) }))).toBe(true);
    expect(f.view.snapshot.entries.map((entry) => entry.id)).toEqual([id(1), id(4), id(2), id(3)]);
    expect(f.receive(patch(3, id(1), [], { after: id(2) }))).toBe(true);
    expect(f.view.snapshot.entries.map((entry) => entry.id)).toEqual([id(1), id(2), id(3)]);
    expect(f.receive(patch(4, id(3), [row(5)], { after: id(1) }))).toBe(false);
  });
  it("preserves live rows when an older page crosses the entry cap", () => {
    const f = fixture();
    let base = 0;
    let next = 100;
    for (let count = 0; count < 1936; ) {
      const size = Math.min(64, 1936 - count);
      const entries = Array.from({ length: size }, () => row(next++));
      expect(
        f.receive(base === 0 ? initial(entries) : patch(base, id(next - size - 1), entries)),
      ).toBe(true);
      base++;
      count += size;
    }
    expect(f.view.requestOlder()).toBe(true);
    const request = f.frames.at(-1)!;
    if (request.type !== "conversation.history.get") throw new Error("missing request");
    expect(f.receive(patch(base++, id(next - 1), [row(next++)]))).toBe(true);
    expect(
      f.receive(
        patch(
          base,
          id(100),
          Array.from({ length: 64 }, (_, i) => row(i + 36)),
          {
            operation: "prepend",
            requestId: request.requestId,
            olderCursor: id("older"),
            history: "unloaded",
          },
        ),
      ),
    ).toBe(true);
    expect(f.view.snapshot).toMatchObject({
      state: "ready",
      notice: "evicted",
      historyStatus: "limit",
    });
    expect(f.view.snapshot.entries).toHaveLength(2000);
    expect(f.view.snapshot.entries[0]?.id).toBe(id(37));
    expect(f.view.snapshot.entries.at(-1)?.id).toBe(id(next - 1));
    expect(applied(f.frames).at(-1)).toMatchObject({
      revision: base + 1,
      retainedCount: 2000,
      oldestId: id(37),
    });
  });

  it("preserves live rows when an older page crosses the byte cap", () => {
    const f = fixture();
    const text = "x".repeat(CONVERSATION_LIMITS.textBytes);
    const detail = "y".repeat(CONVERSATION_LIMITS.detailBytes);
    let base = 0;
    let next = 100;
    while (
      f.view.snapshot.entries.reduce((sum, entry) => sum + encodeCbor(entry).byteLength, 0) <
      LIMITS.bytes - 60_000
    ) {
      const entry = { ...row(next++, text), detail };
      expect(f.receive(base === 0 ? initial([entry]) : patch(base, id(next - 2), [entry]))).toBe(
        true,
      );
      base++;
    }
    expect(f.view.requestOlder()).toBe(true);
    const request = f.frames.at(-1)!;
    if (request.type !== "conversation.history.get") throw new Error("missing request");
    for (let i = 0; i < 2; i++) {
      const entry = { ...row(next++, text), detail };
      expect(f.receive(patch(base++, id(next - 2), [entry]))).toBe(true);
    }
    expect(
      f.receive(
        patch(base, id(100), [{ ...row(99, text), detail }], {
          operation: "prepend",
          requestId: request.requestId,
          olderCursor: id("older"),
          history: "unloaded",
        }),
      ),
    ).toBe(true);
    expect(f.view.snapshot).toMatchObject({
      state: "ready",
      notice: "evicted",
      historyStatus: "limit",
    });
    expect(f.view.snapshot.entries.at(-1)?.id).toBe(id(next - 1));
    expect(
      f.view.snapshot.entries.reduce((sum, entry) => sum + encodeCbor(entry).byteLength, 0),
    ).toBeLessThanOrEqual(LIMITS.bytes);
  });

  it.each(["page", "complete"])(
    "contains a late %s after the live tail evicts the page anchor",
    (response) => {
      const f = fixture();
      f.receive(initial([row(100)]));
      f.view.requestOlder();
      const request = f.frames.at(-1)!;
      if (request.type !== "conversation.history.get") throw new Error("missing request");
      let next = 101;
      for (let base = 1; base <= 32; base++) {
        const entries = Array.from({ length: 64 }, () => row(next++));
        f.receive(patch(base, id(next - 65), entries));
      }
      const retained = f.view.snapshot.entries;
      expect(f.view.snapshot).toMatchObject({ historyStatus: "limit", notice: "evicted" });
      expect(f.view.nextDeadline()).toBeNull();
      if (response === "page") {
        expect(
          f.receive(
            patch(33, id(100), [row(99)], {
              operation: "prepend",
              requestId: request.requestId,
              olderCursor: null,
              history: "complete",
            }),
          ),
        ).toBe(true);
        expect(applied(f.frames).at(-1)).toMatchObject({
          revision: 34,
          oldestId: retained[0]?.id,
          retainedCount: 2000,
        });
      } else {
        f.receive({
          type: "conversation.history.end",
          subscriptionId: SUB,
          generation: GEN,
          requestId: request.requestId,
          reason: "complete",
        });
      }
      expect(f.view.snapshot.entries).toEqual(retained);
      expect(f.view.snapshot).toMatchObject({
        state: "ready",
        historyStatus: "limit",
        history: "unloaded",
        canRequestOlder: false,
      });
    },
  );

  it("preserves current rows when an older cursor expires", () => {
    const f = fixture();
    f.receive(initial());
    f.view.requestOlder();
    const request = f.frames.at(-1)!;
    if (request.type !== "conversation.history.get") throw new Error("missing request");
    f.receive({
      type: "conversation.history.end",
      subscriptionId: SUB,
      generation: GEN,
      requestId: request.requestId,
      reason: "changed",
    });
    expect(f.view.snapshot).toMatchObject({
      state: "ready",
      historyStatus: "unavailable",
      canRequestOlder: false,
    });
    expect(f.view.snapshot.entries).toHaveLength(1);
  });

  it("retries unadmitted refreshes and times out an admitted but unanswered refresh", () => {
    const f = fixture();
    f.state.send = () => false;
    f.view.refresh();
    expect(f.view.nextDeadline()).toBe(250);
    f.state.now = 249;
    f.view.tick();
    expect(f.frames.filter((m) => m.type === "conversation.refresh")).toHaveLength(1);
    f.state.now = 250;
    f.view.tick();
    expect(f.view.nextDeadline()).toBe(750);
    f.state.now = 750;
    f.state.send = () => true;
    f.view.tick();
    expect(f.view.nextDeadline()).toBe(750 + CONVERSATION_LIMITS.progressMs);
    expect(f.frames.filter((m) => m.type === "conversation.refresh")).toHaveLength(3);
    f.state.now = 750 + CONVERSATION_LIMITS.progressMs;
    f.view.tick();
    expect(f.frames.filter((m) => m.type === "conversation.refresh")).toHaveLength(4);
    f.clear("answer");
    expect(f.view.nextDeadline()).toBeNull();
  });

  it("keeps a pending clear acknowledgement across forced recovery", () => {
    const f = fixture();
    f.receive(initial());
    f.state.send = (message) => message.type !== "conversation.cleared";
    f.clear("pending");
    f.view.refresh();
    f.state.send = () => true;
    f.clear("pending");
    expect(f.view.nextDeadline()).toBeNull();
    expect(f.view.snapshot.state).toBe("checking");
    expect(f.receive(initial([row(2)], { generation: id("next-generation") }))).toBe(true);
    expect(f.view.snapshot.entries).toEqual([row(2)]);
  });

  it("coalesces malformed signals and ignores progress statuses until recovery clears", () => {
    const f = fixture();
    f.receive(initial());
    f.view.malformed();
    f.view.malformed();
    expect(f.frames.filter((m) => m.type === "conversation.refresh")).toHaveLength(1);
    for (const state of ["ready", "checking"]) {
      expect(f.receive({ type: "conversation.status", subscriptionId: SUB, state })).toBe(false);
      expect(f.view.snapshot).toMatchObject({
        state: "unavailable",
        entries: [],
        reason: "protocol",
      });
    }
    f.clear("recovered");
    expect(f.view.nextDeadline()).toBeNull();
  });

  it.each(["disable", "close", "clear"])("cancels refresh retry on %s", (action) => {
    const f = fixture();
    f.state.send = () => false;
    f.view.refresh();
    if (action === "clear") f.clear("next");
    else f.view[action as "disable" | "close"]();
    f.state.now = 50_000;
    f.view.tick();
    expect(f.view.nextDeadline()).toBeNull();
    expect(f.frames.filter((m) => m.type === "conversation.refresh")).toHaveLength(1);
  });

  it("preserves opt-out truth despite late batches and malformed traffic", () => {
    const f = fixture();
    f.receive(initial());
    f.view.disable();
    expect(f.receive(patch(1, id(1), [row(2)]))).toBe(false);
    expect(f.receive(initial(), 0)).toBe(false);
    f.view.refresh();
    expect(f.view.snapshot).toMatchObject({ state: "disabled", entries: [] });
    expect(f.frames.some((m) => m.type === "conversation.refresh")).toBe(false);
  });
  it("subscribes independently and keeps loaded older rows through suffix updates", () => {
    const f = fixture();
    expect(f.frames[0]).toEqual({
      type: "conversation.subscribe",
      subscriptionId: SUB,
      sessionId: "herdr:pane",
    });
    expect(f.receive(initial([row(3), row(4)]))).toBe(true);
    expect(f.view.requestOlder()).toBe(true);
    const request = f.frames.at(-1)!;
    if (request.type !== "conversation.history.get") throw new Error("missing history request");
    expect(
      f.receive({
        ...patch(1, id(3), [row(1), row(2)]),
        operation: "prepend",
        requestId: request.requestId,
        olderCursor: null,
        history: "complete",
      }),
    ).toBe(true);
    expect(f.receive(patch(2, id(4), [row(5, "Growing reply")]))).toBe(true);
    expect(f.receive(patch(3, id(4), [row(5, "Finished reply")]))).toBe(true);
    expect(f.view.snapshot.entries.map((entry) => entry.text)).toEqual([
      "Message 1",
      "Message 2",
      "Message 3",
      "Message 4",
      "Finished reply",
    ]);
    expect(applied(f.frames).at(-1)).toMatchObject({
      revision: 4,
      oldestId: id(1),
      newestId: id(5),
      retainedCount: 5,
    });
    expect(f.view.snapshot).toMatchObject({
      state: "ready",
      history: "complete",
      canRequestOlder: false,
    });
  });

  it("requires clear acknowledgement before a different generation and does not replay an old clear", () => {
    const f = fixture();
    f.receive(initial());
    expect(f.receive(initial([row(9)], { generation: id("next") }))).toBe(false);
    expect(f.view.snapshot.entries).toEqual([]);
    expect(f.frames.at(-1)?.type).toBe("conversation.refresh");
    f.clear("clear1");
    expect(f.frames.at(-1)?.type).toBe("conversation.cleared");
    expect(f.receive(initial([row(9)], { generation: id("next") }))).toBe(true);
    f.clear("clear1");
    expect(f.view.snapshot.entries.map((entry) => entry.id)).toEqual([id(9)]);
    f.clear("clear2", "disabled");
    expect(f.view.snapshot).toMatchObject({
      state: "disabled",
      entries: [],
      canRequestOlder: false,
    });
  });

  it("keeps a refused clear ACK pending and permits a new generation only after its retry succeeds", () => {
    const f = fixture();
    f.receive(initial());
    f.state.send = (message) => message.type !== "conversation.cleared";
    f.clear("clear1");
    expect(f.view.snapshot.entries).toEqual([]);
    f.state.send = () => true;
    f.clear("clear1");
    expect(f.receive(initial([row(2)], { generation: id("next") }))).toBe(true);
  });

  it("does not let an old clear ACK lift a newer recovery barrier", () => {
    const f = fixture();
    f.receive(initial());
    f.clear("clear1");
    f.receive(initial([row(2)], { generation: id("next") }));
    f.receive(patch(9, id(2), [row(3)], { generation: id("next") }));
    f.clear("clear1");
    expect(f.receive(initial([row(4)], { generation: id("third") }))).toBe(false);
    f.clear("clear2");
    expect(f.receive(initial([row(4)], { generation: id("third") }))).toBe(true);
  });

  it("does not reuse a retired generation after clear", () => {
    const f = fixture();
    f.receive(initial());
    f.clear("clear1");
    expect(f.receive(initial())).toBe(false);
    expect(f.view.snapshot.entries).toEqual([]);
  });

  it("drops records on a disabled status even if the explicit clear arrives later", () => {
    const f = fixture();
    f.receive(initial());
    f.receive({ type: "conversation.status", subscriptionId: SUB, state: "disabled" });
    expect(f.view.snapshot.entries).toEqual([]);
    f.receive({
      type: "conversation.status",
      subscriptionId: SUB,
      state: "ready",
      caughtUp: false,
    });
    expect(f.receive(initial([row(2)], { generation: id("next") }))).toBe(false);
    f.clear("clear1");
    expect(f.receive(initial([row(2)], { generation: id("next") }))).toBe(true);
  });

  it("acknowledges identical retransmission once more without duplicating rows", () => {
    const f = fixture();
    const batch = initial();
    f.receive(batch);
    f.receive(batch);
    expect(f.view.snapshot.entries).toHaveLength(1);
    expect(applied(f.frames)).toHaveLength(2);
    expect(f.receive({ ...batch, entries: [row(1, "Changed under the same batch ID")] })).toBe(
      false,
    );
    expect(f.view.snapshot.entries).toEqual([]);
  });

  it.each([
    patch(1, id("missing"), [row(2)]),
    patch(1, null, [row(2)]),
    patch(2, id(1), [row(2)]),
    patch(1, id(1), [row(1)]),
    {
      ...patch(1, id(1), [row(0)]),
      operation: "prepend",
      requestId: id("unsolicited"),
      olderCursor: null,
      history: "complete",
    },
  ])("recovers instead of applying an unproven patch or page", (batch) => {
    const f = fixture();
    f.receive(initial());
    expect(f.receive(batch)).toBe(false);
    expect(f.view.snapshot).toMatchObject({
      state: "unavailable",
      entries: [],
      reason: "protocol",
    });
    expect(f.frames.at(-1)?.type).toBe("conversation.refresh");
  });

  it("keeps a timed-out page request owned for an explicit retry and late valid response", () => {
    const f = fixture();
    f.receive(initial([row(3)]));
    expect(f.view.requestOlder()).toBe(true);
    const first = f.frames.at(-1)!;
    expect(f.view.requestOlder()).toBe(false);
    f.state.now = CONVERSATION_LIMITS.progressMs;
    f.view.tick();
    // It asks again by itself shortly; the owner can ask sooner.
    expect(f.view.nextDeadline()).toBe(CONVERSATION_LIMITS.progressMs + 500);
    expect(f.view.snapshot).toMatchObject({ historyStatus: "unavailable", canRequestOlder: true });
    expect(f.view.requestOlder()).toBe(true);
    expect(f.frames.at(-1)).toEqual(first);
    if (first.type !== "conversation.history.get") throw new Error("missing request");
    f.receive({
      ...patch(1, id(3), [row(2)]),
      operation: "prepend",
      requestId: first.requestId,
      olderCursor: id("older"),
      history: "unloaded",
    });
    expect(f.view.snapshot.entries.map((entry) => entry.id)).toEqual([id(2), id(3)]);
    expect(f.view.snapshot.historyStatus).toBe("idle");
    expect(f.view.nextDeadline()).toBeNull();
  });

  it("keeps the same history request after send refusal and accepts only its matching end", () => {
    const f = fixture();
    f.receive(initial());
    f.state.send = (message) => message.type !== "conversation.history.get";
    expect(f.view.requestOlder()).toBe(false);
    const request = f.frames.at(-1)!;
    if (request.type !== "conversation.history.get") throw new Error("missing request");
    f.state.send = () => true;
    expect(f.view.requestOlder()).toBe(true);
    expect(f.frames.at(-1)).toEqual(request);
    expect(
      f.receive({
        type: "conversation.history.end",
        subscriptionId: SUB,
        generation: GEN,
        requestId: id("wrong"),
        reason: "complete",
      }),
    ).toBe(false);
    f.receive({
      type: "conversation.history.end",
      subscriptionId: SUB,
      generation: GEN,
      requestId: request.requestId,
      reason: "complete",
    });
    expect(f.view.snapshot).toMatchObject({
      history: "complete",
      historyStatus: "idle",
      canRequestOlder: false,
    });
  });

  it("bounds retained entry count, marks eviction and reports the actual retained boundary", () => {
    const f = fixture();
    let next = 0;
    let base = 0;
    for (let batch = 0; batch < 32; batch++) {
      const entries = Array.from({ length: 64 }, () => row(next++));
      expect(f.receive(batch === 0 ? initial(entries) : patch(base, id(next - 65), entries))).toBe(
        true,
      );
      base++;
    }
    expect(f.view.snapshot.entries).toHaveLength(LIMITS.entries);
    expect(f.view.snapshot.entries[0]?.id).toBe(id(48));
    expect(f.view.snapshot.notice).toBe("evicted");
    expect(applied(f.frames).at(-1)).toMatchObject({
      oldestId: id(48),
      newestId: id(2047),
      retainedCount: 2000,
    });
  });

  it("bounds retained encoded content separately from entry count", () => {
    const f = fixture();
    const text = "x".repeat(CONVERSATION_LIMITS.textBytes);
    const detail = "y".repeat(CONVERSATION_LIMITS.detailBytes);
    for (let index = 0; index < 180; index++) {
      const entries = [{ ...row(index, text), detail }];
      expect(f.receive(index === 0 ? initial(entries) : patch(index, id(index - 1), entries))).toBe(
        true,
      );
    }
    const entries = f.view.snapshot.entries;
    expect(entries.length).toBeLessThan(180);
    expect(entries.at(-1)?.id).toBe(id(179));
    expect(
      entries.reduce((sum, entry) => sum + encodeCbor(entry).byteLength, 0),
    ).toBeLessThanOrEqual(LIMITS.bytes);
    expect(f.view.snapshot.notice).toBe("evicted");
  });

  it("reserves room for a bounded older page before asking the computer to read it", () => {
    const f = fixture();
    let next = 0;
    for (let batch = 0; batch < 31; batch++) {
      const entries = Array.from({ length: 64 }, () => row(next++));
      f.receive(batch === 0 ? initial(entries) : patch(batch, id(next - 65), entries));
    }
    expect(f.view.snapshot.entries).toHaveLength(1984);
    expect(f.view.requestOlder()).toBe(false);
    expect(f.view.snapshot.historyStatus).toBe("limit");
    expect(f.frames.some((message) => message.type === "conversation.history.get")).toBe(false);
  });

  it("says so when memory is full, rather than that there is more to load", () => {
    const f = fixture();
    let next = 0;
    for (let batch = 0; batch < 31; batch++) {
      const entries = Array.from({ length: 64 }, () => row(next++));
      f.receive(batch === 0 ? initial(entries) : patch(batch, id(next - 65), entries));
    }
    expect(f.view.snapshot).toMatchObject({ canRequestOlder: false, historyStatus: "limit" });
  });
  it("owns immutable presentation values and clears before a reentrant close observer", () => {
    const f = fixture();
    const batch = initial();
    f.receive(batch);
    batch.entries[0]!.text = "Caller changed input";
    expect(f.view.snapshot.entries[0]?.text).toBe("Message 1");
    expect(Object.isFrozen(f.view.snapshot.entries)).toBe(true);
    expect(Object.isFrozen(f.view.snapshot.entries[0])).toBe(true);
    f.state.send = (message) => {
      if (message.type === "conversation.cancel") {
        expect(f.view.snapshot).toMatchObject({ state: "ended", entries: [] });
        expect(f.receive(initial())).toBe(false);
      }
      return true;
    };
    f.view.close();
    expect(f.view.start()).toBe(false);
    expect(f.view.requestOlder()).toBe(false);
    expect(f.view.nextDeadline()).toBeNull();
  });

  it("cannot retain data when the route closes during an applied acknowledgement", () => {
    const f = fixture();
    f.state.send = (message) => {
      if (message.type === "conversation.applied") f.view.close();
      return true;
    };
    f.receive(initial());
    expect(f.view.snapshot).toMatchObject({ state: "ended", entries: [] });
    expect(f.frames.filter((m) => m.type === "conversation.cancel")).toHaveLength(1);
  });

  it("ignores stale subscription traffic and contains malformed owned traffic", () => {
    const f = fixture();
    f.receive(initial());
    expect(f.receive({ ...initial(), subscriptionId: id("stale") }, 0)).toBe(false);
    expect(f.view.snapshot.entries).toHaveLength(1);
    expect(f.receive(patch(1, id(1), [row(2)]), CONVERSATION_LIMITS.envelopeBytes + 1)).toBe(false);
    expect(f.view.snapshot.entries).toEqual([]);
    const refreshes = f.frames.filter((message) => message.type === "conversation.refresh").length;
    f.receive(patch(1, id(1), [row(2)]), 0);
    expect(f.frames.filter((message) => message.type === "conversation.refresh")).toHaveLength(
      refreshes,
    );
  });

  it("keeps a skipped-history notice across the next generation", () => {
    const f = fixture();
    f.receive(initial());
    f.clear("clear1", "skipped");
    f.receive(initial([row(2)], { generation: id("next") }));
    expect(f.view.snapshot.notice).toBe("skipped");
    f.view.close();
    expect(f.view.snapshot.notice).toBeNull();
  });

  it("keeps the rows on screen when the computer skips ahead, and asks for those between", () => {
    const chat = id("chat");
    const f = fixture();
    f.receive(initial([row(1), row(2)]));
    const ready = { type: "conversation.status", subscriptionId: SUB, state: "ready", chat };
    f.receive(ready);
    f.clear("clear1", "skipped");
    expect(f.view.snapshot.entries.map((entry) => entry.id)).toEqual([id(1), id(2)]);
    expect(f.view.snapshot.notice).toBeNull();
    f.receive(initial([row(8), row(9)], { generation: id("next") }));
    f.receive(ready);
    const shown = f.view.snapshot.entries.map((entry) => entry.id);
    expect(shown.slice(0, 2)).toEqual([id(1), id(2)]);
    expect(shown.slice(-2)).toEqual([id(8), id(9)]);
    expect(shown).toHaveLength(5);
    expect(f.frames.at(-1)?.type).toBe("conversation.history.get");
  });

  it("clears the skipped notice once the new generation has caught up", () => {
    const f = fixture();
    f.receive(initial());
    f.clear("clear1", "skipped");
    const ready = (caughtUp: boolean) =>
      f.receive({ type: "conversation.status", subscriptionId: SUB, state: "ready", caughtUp });
    ready(true);
    expect(f.view.snapshot.notice).toBe("skipped");
    f.receive(initial([row(2)], { generation: id("next") }));
    ready(false);
    expect(f.view.snapshot.notice).toBe("skipped");
    ready(true);
    expect(f.view.snapshot.notice).toBeNull();
  });
});

describe("messages queued for the agent", () => {
  const status = (extra: object = {}) => ({
    type: "conversation.status",
    subscriptionId: SUB,
    state: "ready",
    ...extra,
  });

  it("follows each ready status, and one without a queue reports none", () => {
    const f = fixture();
    f.receive(initial());
    expect(f.view.snapshot.queued).toEqual([]);
    f.receive(status({ queued: [{ text: "also run lint" }, { attachment: true }] }));
    expect(f.view.snapshot.queued).toEqual([{ text: "also run lint" }, { attachment: true }]);
    // The computer leaves `queued` out when nothing is queued: that replaces the earlier list.
    f.receive(status());
    expect(f.view.snapshot.queued).toEqual([]);
  });

  it("starts empty for a new generation and when chat can't be shown", () => {
    const f = fixture();
    f.receive(initial());
    f.receive(status({ queued: [{ text: "next" }] }));
    f.clear("clear1");
    expect(f.view.snapshot.queued).toEqual([]);
    f.receive(initial([row(2)], { generation: id("next") }));
    f.receive(status({ queued: [{ text: "next" }] }));
    f.receive({ type: "conversation.status", subscriptionId: SUB, state: "unavailable" });
    expect(f.view.snapshot.queued).toEqual([]);
  });

  it("refuses a queue on a status that isn't ready", () => {
    const f = fixture();
    f.receive(initial());
    f.receive({
      type: "conversation.status",
      subscriptionId: SUB,
      state: "checking",
      queued: [{ text: "x" }],
    });
    expect(f.view.snapshot.queued).toEqual([]);
  });
});

describe("recovery keeps loaded rows", () => {
  const CHAT = id("chat");
  const ready = (chat = CHAT) => ({
    type: "conversation.status",
    subscriptionId: SUB,
    state: "ready",
    chat,
  });
  const NEXT = id("next-generation");
  /** Rows 1-6 shown: the first page 4-6, then an older page 1-3. */
  function loaded() {
    const f = fixture();
    f.receive(initial([row(4), row(5), row(6)]));
    f.receive(ready());
    expect(f.view.requestOlder()).toBe(true);
    const request = f.frames.at(-1)!;
    if (request.type !== "conversation.history.get") throw new Error("missing request");
    f.receive({
      type: "conversation.batch",
      subscriptionId: SUB,
      generation: GEN,
      batchId: id("older"),
      baseRevision: 1,
      revision: 2,
      operation: "prepend",
      requestId: request.requestId,
      anchor: id(4),
      entries: [row(1), row(2), row(3)],
      olderCursor: id("cursor2"),
      history: "unloaded",
    });
    expect(f.view.snapshot.entries.map((entry) => entry.text)).toEqual(
      [1, 2, 3, 4, 5, 6].map((n) => `Message ${n}`),
    );
    return f;
  }
  /** The same rows as the computer sends them again, under new wire ids. */
  const again = (n: number) => row(100 + n, `Message ${n}`);
  const texts = (f: ReturnType<typeof fixture>) =>
    f.view.snapshot.entries.map((entry) => entry.text);

  it("keeps older pages through a revision gap, reloading them under the new generation", () => {
    const f = loaded();
    // A batch from a revision the phone never saw: recovery.
    expect(f.receive(patch(5, id(6), [row(7)]))).toBe(false);
    expect(f.frames.at(-1)).toMatchObject({ type: "conversation.refresh" });
    f.clear("recovery");
    f.receive(
      initial([again(5), again(6), again(7)], {
        generation: NEXT,
        batchId: id("reset2"),
        olderCursor: id("cursor3"),
      }),
    );
    f.receive(ready());
    // The rows above the new first page stay on screen while they load again.
    expect(texts(f)).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `Message ${n}`));
    const request = f.frames.at(-1)!;
    expect(request).toMatchObject({
      type: "conversation.history.get",
      generation: NEXT,
      cursor: id("cursor3"),
    });
    if (request.type !== "conversation.history.get") throw new Error("missing request");
    f.receive({
      type: "conversation.batch",
      subscriptionId: SUB,
      generation: NEXT,
      batchId: id("older2"),
      baseRevision: 1,
      revision: 2,
      operation: "prepend",
      requestId: request.requestId,
      anchor: id(105),
      entries: [again(2), again(3), again(4)],
      olderCursor: id("cursor4"),
      history: "unloaded",
    });
    expect(texts(f)).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `Message ${n}`));
    // Rows already shown keep their ids, so the list stays where the owner left it.
    expect(f.view.snapshot.entries.map((entry) => entry.id)).toEqual(
      [1, 2, 3, 4, 5, 6, 107].map((n) => id(n)),
    );
    // One kept row is left: the next older page is asked for at once.
    expect(f.frames.at(-1)).toMatchObject({
      type: "conversation.history.get",
      generation: NEXT,
      cursor: id("cursor4"),
    });
  });

  it("knows tool steps again whose pairing keys are new after a reconnect", () => {
    const step = (n: number, kind: "tool-call" | "tool-result", key: string, at = n) => ({
      ...row(at, `Step ${n}`),
      kind,
      link: key.repeat(16),
      ...(kind === "tool-result" && { job: key.repeat(16), jobState: "started" as const }),
    });
    const f = fixture();
    f.receive(initial([step(4, "tool-call", "a"), step(5, "tool-result", "a"), row(6)]));
    f.receive(ready());
    const older = (generation: string, anchor: string, entries: ConversationWireEntry[]) => {
      const request = f.frames.at(-1)!;
      if (request.type !== "conversation.history.get") throw new Error("missing request");
      f.receive({
        type: "conversation.batch",
        subscriptionId: SUB,
        generation,
        batchId: id(generation === GEN ? "older" : "older2"),
        baseRevision: 1,
        revision: 2,
        operation: "prepend",
        requestId: request.requestId,
        anchor,
        entries,
        olderCursor: id("cursor2"),
        history: "unloaded",
      });
    };
    f.view.requestOlder();
    older(GEN, id(4), [row(1), step(2, "tool-call", "b"), step(3, "tool-result", "b")]);
    const shown = f.view.snapshot.entries.map((entry) => entry.id);
    expect(shown).toHaveLength(6);
    f.receive(patch(5, id(6), [row(7)]));
    f.clear("recovery");
    f.receive(
      initial(
        [
          step(4, "tool-call", "c", 104),
          step(5, "tool-result", "c", 105),
          row(106, "Message 6"),
          row(107, "Message 7"),
        ],
        { generation: NEXT, batchId: id("reset2"), olderCursor: id("cursor3") },
      ),
    );
    f.receive(ready());
    expect(f.view.snapshot.entries.map((entry) => entry.id)).toEqual([...shown, id(107)]);
    older(NEXT, id(104), [step(2, "tool-call", "d", 102), step(3, "tool-result", "d", 103)]);
    const after = f.view.snapshot.entries;
    expect(after.map((entry) => entry.id)).toEqual([...shown, id(107)]);
    // The rows carry the new keys, which the results still to come will name.
    expect(after.slice(1, 5).map((entry) => entry.link?.[0])).toEqual(["d", "d", "c", "c"]);
  });

  it("still pairs a kept call with its result once the computer's keys are new", () => {
    const f = fixture();
    const keyed = (n: number, kind: "tool-call" | "tool-result", key: string, at = n) => ({
      ...row(at, `Step ${n}`),
      kind,
      link: key.repeat(16),
    });
    f.receive(
      initial([row(1), keyed(2, "tool-call", "a"), keyed(3, "tool-result", "a"), row(4), row(5)]),
    );
    f.receive(ready());
    f.receive(patch(5, id(5), [row(6)]));
    f.clear("recovery");
    f.receive(
      initial([keyed(3, "tool-result", "b", 103), row(104, "Message 4"), row(105, "Message 5")], {
        generation: NEXT,
        batchId: id("reset2"),
        olderCursor: id("cursor3"),
      }),
    );
    f.receive(ready());
    const [, call, result] = f.view.snapshot.entries;
    expect(call).toMatchObject({ id: id(2), kind: "tool-call" });
    expect(result).toMatchObject({ id: id(3), kind: "tool-result" });
    expect(call!.link).toBe(result!.link);
  });

  it("lines up a long overlap although the rows after it changed while away", () => {
    const f = fixture();
    f.receive(initial(Array.from({ length: 30 }, (_, i) => row(i + 1))));
    f.receive(ready());
    f.receive(patch(5, id(30), [row(31)]));
    f.clear("recovery");
    f.receive(
      initial(
        Array.from({ length: 28 }, (_, i) =>
          row(i + 103, i + 3 > 24 ? `Changed ${i + 3}` : `Message ${i + 3}`),
        ),
        { generation: NEXT, batchId: id("reset2"), olderCursor: id("cursor3") },
      ),
    );
    f.receive(ready());
    expect(texts(f)).not.toContain("Messages in between are still loading");
    expect(new Set(texts(f)).size).toBe(texts(f).length);
  });

  it("doesn't take a short exchange said twice for the place it left off", () => {
    const f = fixture();
    const said = ["Interrupted", "continue"];
    f.receive(
      initial([
        ...said.map((text, i) => row(i + 1, text)),
        ...Array.from({ length: 20 }, (_, i) => row(i + 3)),
      ]),
    );
    f.receive(ready());
    f.receive(patch(5, id(22), [row(23)]));
    f.clear("recovery");
    f.receive(
      initial(
        [
          ...said.map((text, i) => row(i + 201, text)),
          ...Array.from({ length: 30 }, (_, i) => row(i + 203)),
        ],
        { generation: NEXT, batchId: id("reset2"), olderCursor: id("cursor3") },
      ),
    );
    f.receive(ready());
    expect(texts(f)).toContain("Message 22");
    expect(texts(f)).toContain("Messages in between are still loading");
  });

  it("drops kept rows when the new generation shows another chat", () => {
    const f = loaded();
    f.view.refresh();
    f.clear("recovery");
    f.receive(initial([again(5), again(6)], { generation: NEXT, batchId: id("reset2") }));
    f.receive(ready(id("other-chat")));
    expect(texts(f)).toEqual(["Message 5", "Message 6"]);
    expect(f.frames.at(-1)?.type).not.toBe("conversation.history.get");
  });

  it("drops kept rows when the new first page is the whole chat and doesn't follow them", () => {
    const f = loaded();
    f.view.refresh();
    f.clear("recovery");
    f.receive(
      initial([row(200, "Elsewhere")], {
        generation: NEXT,
        batchId: id("reset2"),
        olderCursor: null,
        history: "complete",
      }),
    );
    f.receive(ready());
    expect(texts(f)).toEqual(["Elsewhere"]);
  });

  describe("after a long time away, when the new first page starts below every kept row", () => {
    const BETWEEN = "Messages in between are still loading";
    const numbered = (...ns: (number | string)[]) =>
      ns.map((n) => (typeof n === "number" ? `Message ${n}` : n));
    function back(first = [again(11), again(12)]) {
      const f = loaded();
      f.view.refresh();
      f.clear("recovery");
      f.receive(initial(first, { generation: NEXT, batchId: id("reset2") }));
      return f;
    }
    let pages = 0;
    const older = (f: ReturnType<typeof fixture>, entries: ConversationBatch["entries"]) => {
      const request = f.frames.at(-1)!;
      if (request.type !== "conversation.history.get") throw new Error("missing request");
      const page = ++pages;
      const revision = applied(f.frames).at(-1)!.revision;
      expect(
        f.receive({
          type: "conversation.batch",
          subscriptionId: SUB,
          generation: NEXT,
          batchId: id(`gap${page}`),
          baseRevision: revision,
          revision: revision + 1,
          operation: "prepend",
          requestId: request.requestId,
          anchor: applied(f.frames).at(-1)!.oldestId,
          entries,
          olderCursor: id(`gapcursor${page}`),
          history: "unloaded",
        }),
      ).toBe(true);
    };

    it("keeps them, says what is missing, and joins them once the pages meet", () => {
      const f = back();
      // Whose chat it is, is not known yet: only the rows already on screen, to read.
      expect(texts(f)).toEqual(numbered(1, 2, 3, 4, 5, 6));
      expect(f.view.snapshot).toMatchObject({ heldChat: CHAT, canRequestOlder: false });
      f.receive(ready());
      expect(texts(f)).toEqual(numbered(1, 2, 3, 4, 5, 6, BETWEEN, 11, 12));
      // Carried to the next connection, the two halves would read as one conversation.
      expect(f.view.carry()!.entries.map((entry) => entry.text)).toEqual(numbered(11, 12));
      older(f, [again(8), again(9), again(10)]);
      expect(texts(f)).toEqual(numbered(1, 2, 3, 4, 5, 6, BETWEEN, 8, 9, 10, 11, 12));
      older(f, [again(5), again(6), again(7)]);
      expect(texts(f)).toEqual(numbered(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12));
      // Rows on screen keep their ids, so the reader's place holds.
      expect(f.view.snapshot.entries.slice(0, 6).map((entry) => entry.id)).toEqual(
        [1, 2, 3, 4, 5, 6].map((n) => id(n)),
      );
      expect(new Set(f.view.snapshot.entries.map((entry) => entry.id)).size).toBe(12);
    });

    it("keeps the ids of rows a loaded page steps right over", () => {
      const f = back();
      f.receive(ready());
      const all = Array.from({ length: 16 }, (_, n) => again(n - 5));
      older(f, all);
      expect(texts(f)).toEqual([...all.map((entry) => entry.text), ...numbered(11, 12)]);
      expect(f.view.snapshot.entries.slice(6, 12).map((entry) => entry.id)).toEqual(
        [1, 2, 3, 4, 5, 6].map((n) => id(n)),
      );
    });

    it.each([1, 2, 3])("finds them when a page starts %i rows above", (above) => {
      const f = back();
      f.receive(ready());
      const page = Array.from({ length: 10 + above }, (_, n) => again(n + 1 - above));
      older(f, page);
      expect(texts(f)).toEqual([...page.map((entry) => entry.text), ...numbered(11, 12)]);
    });

    it("keeps the rows being read when a stall holds the pages up, and joins them later", () => {
      const f = back();
      f.receive(ready());
      const LATE = "Messages in between haven’t loaded yet. Still trying.";
      // Nothing comes for five minutes: past the quick retries, it says so and keeps asking.
      for (let second = 0; second < 300; second++) {
        f.state.now += 1000;
        f.view.tick();
      }
      expect(texts(f)).toEqual(numbered(1, 2, 3, 4, 5, 6, LATE, 11, 12));
      const asked = f.frames.filter((frame) => frame.type === "conversation.history.get").length;
      expect(asked).toBeLessThan(20);
      f.state.now += 60_000;
      f.view.tick();
      older(f, [again(8), again(9), again(10)]);
      expect(texts(f)).toEqual(numbered(1, 2, 3, 4, 5, 6, BETWEEN, 8, 9, 10, 11, 12));
      older(f, [again(5), again(6), again(7)]);
      expect(texts(f)).toEqual(numbered(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12));
    });

    it("never puts them above another chat", () => {
      const f = back();
      f.receive(ready(id("other-chat")));
      expect(texts(f)).toEqual(numbered(11, 12));
    });

    it("lets them go when the pages don't meet them within a bound", () => {
      const f = back([again(1000)]);
      f.receive(ready());
      for (let page = 1; page <= 16; page++) {
        expect(texts(f)[0]).toBe("Message 1");
        older(f, [again(1000 - page)]);
      }
      expect(texts(f)[0]).toBe("Message 984");
      expect(texts(f)).not.toContain(BETWEEN);
    });

    it("shows no row twice when the new page already holds all of them", () => {
      const rows = Array.from({ length: 12 }, (_, n) => again(n - 4));
      const f = back(rows);
      f.receive(ready());
      expect(texts(f)).toEqual(rows.map((entry) => entry.text));
    });
  });

  it("drops kept rows when the source becomes unavailable", () => {
    const f = loaded();
    f.view.refresh();
    f.receive({
      type: "conversation.clear",
      subscriptionId: SUB,
      clearId: id("gone"),
      reason: "unavailable",
    });
    f.receive(initial([again(5), again(6)], { generation: NEXT, batchId: id("reset2") }));
    f.receive(ready());
    expect(texts(f)).toEqual(["Message 5", "Message 6"]);
  });

  it("doesn't call the oldest kept row the beginning while it waits for a first page", () => {
    const f = loaded();
    f.clear("recovery");
    expect(f.view.snapshot).toMatchObject({ state: "ready", history: "unloaded" });
    const carried = f.view.carry()!;
    expect(fixture({ ...carried, entries: [...carried.entries] }).view.snapshot.history).toBe(
      "unloaded",
    );
    // It is, once the computer has said so.
    const whole = fixture();
    whole.receive(initial([row(1), row(2)], { olderCursor: null, history: "complete" }));
    whole.receive(ready());
    whole.clear("recovery");
    expect(whole.view.snapshot).toMatchObject({ state: "ready", history: "complete" });
  });
  it("keeps the rows being read when one between them changed while away", () => {
    const f = fixture({ entries: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => row(n)), chat: CHAT });
    f.receive(initial([again(7), again(8), again(9)], { generation: NEXT }));
    f.receive(ready());
    const request = f.frames.at(-1)!;
    if (request.type !== "conversation.history.get") throw new Error("missing request");
    f.receive({
      type: "conversation.batch",
      subscriptionId: SUB,
      generation: NEXT,
      batchId: id("page"),
      baseRevision: 1,
      revision: 2,
      operation: "prepend",
      requestId: request.requestId,
      anchor: id(107),
      entries: [again(3), again(4), row(105, "Changed"), again(6)],
      olderCursor: id("cursor2"),
      history: "unloaded",
    });
    expect(texts(f)).toEqual(
      ["1", "2", "3", "4", "", "6", "7", "8", "9"].map((n) => (n ? `Message ${n}` : "Changed")),
    );
    expect(f.view.snapshot.entries.slice(0, 4).map((entry) => entry.id)).toEqual(
      [1, 2, 3, 4].map((n) => id(n)),
    );
  });
  it("says of the rows on screen what lies above them, not of another page", () => {
    const partial = fixture({ entries: [row(5), row(6)], chat: CHAT });
    // Another chat's only page, before the computer names it.
    partial.receive(initial([again(1)], { olderCursor: null, history: "complete" }));
    expect(partial.view.snapshot).toMatchObject({ heldChat: CHAT, history: "unloaded" });
    expect(partial.view.carry()!.history).toBe("unloaded");
    // The whole chat, kept through one reconnect and then another before it loaded again.
    const whole = new MobileConversation({
      subscriptionId: SUB,
      sessionId: "herdr:pane",
      carried: { entries: [1, 2, 3, 4].map((n) => row(n)), chat: CHAT, history: "complete" },
      now: () => 0,
      newRequestId: () => id("request"),
      send: () => true,
    });
    whole.start();
    const batch = initial([again(3), again(4)], { generation: NEXT });
    whole.receive(batch, encodeCbor(batch).byteLength);
    whole.receive(ready(), 100);
    expect(whole.snapshot.entries).toHaveLength(4);
    expect(whole.snapshot.history).toBe("complete");
    expect(whole.carry()!.history).toBe("complete");
  });
  it("keeps an old message that a new one repeats", () => {
    const f = fixture({
      entries: [row(1), row(2, "continue"), row(3), row(4), row(5)],
      chat: CHAT,
    });
    f.receive(initial([again(4), again(5), row(106, "continue")], { generation: NEXT }));
    f.receive(ready());
    expect(texts(f)).toEqual([
      "Message 1",
      "continue",
      "Message 3",
      "Message 4",
      "Message 5",
      "continue",
    ]);
  });
  it("waits for an older page when an exchange said again could line up in two places", () => {
    const f = fixture({ entries: [1, 2, 3, 4].map((n) => row(n)), chat: CHAT });
    // "Message 3" and "Message 4" were said again while away; the new first page is the last three.
    const page = [again(4), row(203, "Message 3"), row(204, "Message 4")];
    f.receive(initial(page, { generation: NEXT }));
    f.receive(ready());
    expect(texts(f)).toEqual([
      ...[1, 2, 3, 4].map((n) => `Message ${n}`),
      "Messages in between are still loading",
      ...[4, 3, 4].map((n) => `Message ${n}`),
    ]);
    const request = f.frames.at(-1)!;
    if (request.type !== "conversation.history.get") throw new Error("missing request");
    f.receive({
      type: "conversation.batch",
      subscriptionId: SUB,
      generation: NEXT,
      batchId: id("page"),
      baseRevision: 1,
      revision: 2,
      operation: "prepend",
      requestId: request.requestId,
      anchor: id(104),
      entries: [again(1), again(2), again(3)],
      olderCursor: null,
      history: "complete",
    });
    expect(texts(f)).toEqual([1, 2, 3, 4, 3, 4].map((n) => `Message ${n}`));
    expect(f.view.snapshot.entries.slice(0, 4).map((entry) => entry.id)).toEqual(
      [1, 2, 3, 4].map((n) => id(n)),
    );
  });
  it("shows no row twice when one moved into a page loaded again", () => {
    const f = fixture({ entries: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => row(n)), chat: CHAT });
    f.receive(initial([again(7), again(8), again(9)], { generation: NEXT }));
    f.receive(ready());
    const request = f.frames.at(-1)!;
    if (request.type !== "conversation.history.get") throw new Error("missing request");
    f.receive({
      type: "conversation.batch",
      subscriptionId: SUB,
      generation: NEXT,
      batchId: id("page"),
      baseRevision: 1,
      revision: 2,
      operation: "prepend",
      requestId: request.requestId,
      anchor: id(107),
      entries: [again(4), again(5), again(3), again(6)],
      olderCursor: id("cursor2"),
      history: "unloaded",
    });
    expect(texts(f)).toEqual([1, 2, 4, 5, 3, 6, 7, 8, 9].map((n) => `Message ${n}`));
  });
  it("keeps showing loaded rows through a recovery, read-only", () => {
    const f = loaded();
    f.view.refresh();
    expect(texts(f)).toHaveLength(6);
    expect(f.view.snapshot).toMatchObject({ state: "ready", chat: null, heldChat: CHAT });
    f.clear("recovery");
    expect(texts(f)).toHaveLength(6);
    expect(f.view.snapshot).toMatchObject({ canRequestOlder: false, heldChat: CHAT });
  });

  it("carries loaded rows into the subscription that follows a reconnect", () => {
    const before = loaded();
    const carried = before.view.carry()!;
    before.view.close();
    expect(before.view.carry()).toBeNull();
    const f = fixture({ entries: [...carried.entries], chat: carried.chat });
    expect(texts(f)).toHaveLength(6);
    expect(f.view.snapshot).toMatchObject({ state: "ready", chat: null, heldChat: CHAT });
    f.receive(initial([again(5), again(6), again(7)], { generation: NEXT }));
    f.receive(ready());
    expect(texts(f)).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `Message ${n}`));
    expect(f.view.snapshot.entries.slice(0, 6).map((entry) => entry.id)).toEqual(
      [1, 2, 3, 4, 5, 6].map((n) => id(n)),
    );
    expect(f.view.snapshot).toMatchObject({ chat: CHAT, heldChat: null });
    // The computer is told its own ids, never the ones on screen.
    expect(applied(f.frames).at(-1)).toMatchObject({ oldestId: id(105), newestId: id(107) });
    // A changed row keeps its place and id with its new words.
    f.receive(
      patch(1, id(105), [row(106, "Message 6, longer")], { generation: NEXT, after: id(107) }),
    );
    expect(f.view.snapshot.entries[5]).toMatchObject({ id: id(6), text: "Message 6, longer" });
  });

  it("lines older rows up with a first page whose large steps came shortened", () => {
    const step = (n: number, short = false): ConversationWireEntry => ({
      id: id(short ? 100 + n : n),
      kind: n % 2 ? "tool-call" : "tool-result",
      text: `${n} ${"x".repeat(short ? 510 : 6000)}`,
      ...(short ? { truncated: true as const } : { detail: `Detail ${n}` }),
    });
    const f = fixture({ entries: [1, 2, 3, 4, 5, 6].map((n) => step(n)), chat: CHAT });
    // Every other row on the first page is shortened, so no two whole rows match in a run.
    f.receive(
      initial([step(3, true), { ...step(4), id: id(104) }, step(5, true), step(6, true)], {
        generation: NEXT,
      }),
    );
    f.receive(ready());
    expect(f.view.snapshot.entries.map((entry) => entry.id)).toEqual(
      [1, 2, 3, 4, 5, 6].map((n) => id(n)),
    );
  });

  const checklist = (value: number, text: string) => ({
    id: id(value),
    kind: "status" as const,
    text,
  });
  it("shows no row twice when one between the kept rows has moved to the end", () => {
    const f = fixture({
      entries: [row(1), checklist(2, "□ Step"), row(3), row(4)],
      chat: CHAT,
    });
    f.receive(
      initial([again(1), again(3), again(4), checklist(105, "✔ Step")], {
        generation: NEXT,
        history: "complete",
        olderCursor: null,
      }),
    );
    f.receive(ready());
    expect(texts(f)).toEqual(["Message 1", "Message 3", "Message 4", "✔ Step"]);
  });

  it("keeps the rows above when a row moved to the end and more history remains", () => {
    const f = fixture({
      entries: [row(1), row(2), checklist(3, "□ Step"), row(4), row(5)],
      chat: CHAT,
    });
    f.receive(
      initial([again(2), again(4), again(5), checklist(106, "✔ Step")], { generation: NEXT }),
    );
    f.receive(ready());
    expect(texts(f)).toEqual(["Message 1", "Message 2", "Message 4", "Message 5", "✔ Step"]);
    const ids = f.view.snapshot.entries.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("drops another chat's rows when the chat is named before its first page", () => {
    const f = fixture({ entries: [row(1), row(2), row(3)], chat: "another-chat" });
    f.receive(ready());
    f.receive(initial([again(3), again(4)], { generation: NEXT }));
    expect(texts(f)).toEqual(["Message 3", "Message 4"]);
  });

  it("keeps the rows on screen when the chat is named before its first page", () => {
    const f = fixture({ entries: [row(1), row(2), row(3)], chat: CHAT });
    f.receive(ready());
    // The page is still to come: what was on screen stays, and can still be carried on.
    expect(texts(f)).toEqual([1, 2, 3].map((n) => `Message ${n}`));
    expect(f.view.snapshot.heldChat).toBe(CHAT);
    expect(f.view.carry()?.entries).toHaveLength(3);
    f.receive(initial([again(3), again(4)], { generation: NEXT }));
    expect(texts(f)).toEqual([1, 2, 3, 4].map((n) => `Message ${n}`));
    expect(f.view.snapshot).toMatchObject({ chat: CHAT, heldChat: null });
  });

  it("keeps no more rows than the limit however often the owner leaves and returns", () => {
    // A busy chat looked at briefly, again and again: each return carries on from the rows on
    // screen and adds a page of new ones, before the older pages have loaded again.
    let carried: CarriedConversation = { entries: [row(1)], chat: CHAT };
    let last = 1;
    let history: unknown;
    for (let visit = 1; visit <= 50; visit++) {
      const f = fixture(carried);
      const page = Array.from({ length: 61 }, (_, index) =>
        row(visit * 10_000 + last + index, `Message ${last + index}`),
      );
      last += 60;
      f.receive(initial(page, { generation: id(`visit${visit}`) }));
      f.receive(ready());
      expect(f.view.snapshot.entries.length).toBeLessThanOrEqual(LIMITS.entries);
      expect(texts(f).at(-1)).toBe(`Message ${last}`);
      history = f.view.snapshot.history;
      carried = f.view.carry()!;
    }
    // The newest rows are the ones kept, a full view of them bar the row both pages share.
    expect(carried.entries.length).toBeGreaterThanOrEqual(LIMITS.entries - 1);
    // Rows were let go above the first one on screen: there is more up there.
    expect(history).toBe("unloaded");
  });

  it("counts the size of kept rows against the limit too", () => {
    const big = (n: number, base = 0) => row(base + n, `${n} ${"x".repeat(16_000)}`);
    const kept = Array.from({ length: 300 }, (_, index) => big(index + 1));
    const f = fixture({ entries: kept, chat: CHAT });
    // One big row is all a page has room for.
    f.receive(initial([big(300, 1000), row(1301, "newest")], { generation: NEXT }));
    f.receive(ready());
    const shown = f.view.snapshot.entries;
    const size = shown.reduce((total, entry) => total + encodeCbor(entry).byteLength, 0);
    expect(size).toBeLessThanOrEqual(LIMITS.bytes);
    expect(size).toBeGreaterThan(LIMITS.bytes - 40_000);
    expect(shown.at(-1)?.text).toBe("newest");
    expect(shown.length).toBeLessThan(300);
    expect(f.view.snapshot.history).toBe("unloaded");
  });

  it("lets go of nothing when a chat that fits comes back unchanged", () => {
    const kept = Array.from({ length: LIMITS.entries }, (_, index) => row(index + 1));
    const f = fixture({ entries: kept, chat: CHAT });
    // The first page repeats the newest rows, and comes before the status that names the chat.
    const page = Array.from({ length: 64 }, (_, index) => again(LIMITS.entries - 63 + index));
    f.receive(initial(page, { generation: NEXT }));
    f.receive(ready());
    expect(texts(f)).toHaveLength(LIMITS.entries);
    expect(texts(f)[0]).toBe("Message 1");
  });

  it("stops asking for the pages in between once the last kept row is let go", () => {
    const small = { entries: 70, bytes: LIMITS.bytes };
    const frames: ConversationMessage[] = [];
    let next = 0;
    const view = new MobileConversation({
      subscriptionId: SUB,
      sessionId: "herdr:pane",
      limits: small,
      carried: { entries: [row(1), row(2)], chat: CHAT },
      now: () => 0,
      newRequestId: () => id(`request${++next}`),
      send: (message) => {
        frames.push(message);
        return true;
      },
    });
    const receive = (message: unknown) => view.receive(message, encodeCbor(message).byteLength);
    view.start();
    // Far below the kept rows: a gap, and a page asked for to close it.
    receive(initial([row(50), row(51)], { generation: NEXT }));
    receive(ready());
    expect(view.snapshot.entries.map((entry) => entry.text)).toContain("Message 1");
    // Live rows fill the view: the kept ones go, and with them the gap.
    const live = Array.from({ length: 64 }, (_, index) => row(52 + index));
    receive(patch(1, id(51), live, { generation: NEXT }));
    receive(patch(2, id(115), [row(116), row(117), row(118), row(119)], { generation: NEXT }));
    const shown = view.snapshot.entries.map((entry) => entry.text);
    expect(shown).toHaveLength(70);
    expect(shown[0]).toBe("Message 50");
    expect((view as unknown as { older: unknown }).older).toBeNull();
  });

  it("never carries rows once chat is off or the session ended", () => {
    for (const reason of ["disabled", "ended"] as const) {
      const f = loaded();
      f.receive({
        type: "conversation.clear",
        subscriptionId: SUB,
        clearId: id("over"),
        reason,
      });
      expect(f.view.carry()).toBeNull();
      expect(f.view.snapshot.entries).toEqual([]);
    }
  });
});

describe("older pages recover by themselves", () => {
  const gets = (f: ReturnType<typeof fixture>) =>
    f.frames.filter((frame) => frame.type === "conversation.history.get");
  const end = (f: ReturnType<typeof fixture>, reason: string) => {
    const request = gets(f).at(-1)!;
    if (request.type !== "conversation.history.get") throw new Error("missing request");
    return f.receive({
      type: "conversation.history.end",
      subscriptionId: SUB,
      generation: GEN,
      requestId: request.requestId,
      reason,
    });
  };

  it("asks again under a new id after a failed page, a bounded number of times", () => {
    const f = fixture();
    f.receive(initial([row(3)]));
    f.view.requestOlder();
    for (let i = 0; i < 20; i++) {
      end(f, "unavailable");
      const next = f.view.nextDeadline();
      if (next === null) break;
      f.state.now = next;
      f.view.tick();
    }
    const requests = gets(f).map((m) => (m.type === "conversation.history.get" ? m.requestId : ""));
    expect(requests).toHaveLength(6);
    // The computer repeats its stored answer to an id it has seen.
    expect(new Set(requests).size).toBe(6);
    expect(f.view.nextDeadline()).toBeNull();
    // The owner can still ask.
    expect(f.view.snapshot.canRequestOlder).toBe(true);
    expect(f.view.requestOlder()).toBe(true);
  });

  it("starts a fresh generation when the computer lost the place, keeping the rows", () => {
    const f = fixture();
    f.receive(initial([row(3)]));
    f.receive({
      type: "conversation.status",
      subscriptionId: SUB,
      state: "ready",
      chat: id("chat"),
    });
    f.view.requestOlder();
    end(f, "changed");
    expect(f.frames.at(-1)?.type).toBe("conversation.refresh");
    expect(f.view.snapshot.entries.map((entry) => entry.id)).toEqual([id(3)]);
  });

  it("never puts one chat's rows above another's that begins with the same row", () => {
    const f = fixture({ entries: [row(1), row(2), row(3, "continue")], chat: id("chat") });
    f.receive(initial([row(1003, "continue"), row(1004)]));
    // The first page comes before the status that names its chat.
    expect(f.view.snapshot.entries.map((entry) => entry.id)).toEqual([id(1), id(2), id(3)]);
    const other = id("other");
    f.receive({ type: "conversation.status", subscriptionId: SUB, state: "ready", chat: other });
    expect(f.view.snapshot.entries.map((entry) => entry.id)).toEqual([id(1003), id(1004)]);
  });

  it("keeps joined rows when the computer can go back no further, unless that is the beginning", () => {
    const chat = id("chat");
    for (const [history, count] of [
      ["unloaded", 9],
      ["complete", 3],
    ] as const) {
      const f = fixture({ entries: Array.from({ length: 9 }, (_, i) => row(i + 1)), chat });
      const fresh = (n: number) => row(1000 + n, `Message ${n}`);
      f.receive(initial([fresh(7), fresh(8), fresh(9)], { olderCursor: null, history }));
      f.receive({ type: "conversation.status", subscriptionId: SUB, state: "ready", chat });
      expect(f.view.snapshot.entries).toHaveLength(count);
    }
  });

  /** A chat whose place was lost for the third time: only the owner asks again now. */
  function lost(late = false) {
    const f = fixture();
    const chat = id("chat");
    for (let round = 0; round < 3; round++) {
      const generation = id(`lost${round}`);
      f.receive(initial([row(3)], { generation, batchId: id(`l${round}`) }));
      f.receive({ type: "conversation.status", subscriptionId: SUB, state: "ready", chat });
      expect(f.view.requestOlder()).toBe(true);
      if (late && round === 2) {
        f.state.now = f.view.nextDeadline()!;
        f.view.tick();
      }
      const request = gets(f).at(-1) as { requestId: string };
      f.receive({
        type: "conversation.history.end",
        subscriptionId: SUB,
        generation,
        requestId: request.requestId,
        reason: "changed",
      });
      if (round < 2) f.clear(`lost-clear${round}`);
    }
    return { ...f, generation: id("lost2") };
  }
  const refreshed = (f: { frames: ConversationMessage[] }) =>
    f.frames.filter((frame) => frame.type === "conversation.refresh").length;

  it("asks again by itself no more once the place is lost, even if that answer came late", () => {
    const f = lost(true);
    expect(refreshed(f)).toBe(2);
    expect(f.view.nextDeadline()).toBeNull();
    f.state.now += 60_000;
    f.view.tick();
    expect(refreshed(f)).toBe(2);
    expect(f.view.snapshot.canRequestOlder).toBe(true);
  });

  it("offers to ask again only while the rows can be kept and there is room for more", () => {
    const unnamed = lost();
    unnamed.receive({ type: "conversation.status", subscriptionId: SUB, state: "checking" });
    unnamed.receive({ type: "conversation.status", subscriptionId: SUB, state: "ready" });
    expect(unnamed.view.snapshot).toMatchObject({ state: "ready", canRequestOlder: false });
    expect(unnamed.view.requestOlder()).toBe(false);
    expect(unnamed.view.snapshot.entries).toHaveLength(1);

    const full = lost();
    let last = 3;
    for (let batch = 1; batch <= 31; batch++) {
      const entries = Array.from({ length: 64 }, (_, i) => row(batch * 100 + i));
      full.receive(patch(batch, id(last), entries, { generation: full.generation }));
      last = batch * 100 + 63;
    }
    expect(full.view.snapshot.entries).toHaveLength(1985);
    expect(full.view.snapshot.canRequestOlder).toBe(false);
    expect(full.view.requestOlder()).toBe(false);
  });

  it("stops refreshing when the place is lost again just above a page it could load", () => {
    const f = fixture();
    const chat = id("chat");
    for (let round = 0; round < 8; round++) {
      const generation = id(`loop${round}`);
      const base = 1000 * (round + 1);
      f.receive(initial([row(base + 2, "Message 2")], { generation, batchId: id(`lr${round}`) }));
      f.receive({ type: "conversation.status", subscriptionId: SUB, state: "ready", chat });
      const asked = () => gets(f).at(-1) as { requestId: string; generation: string } | undefined;
      if (asked()?.generation !== generation) f.view.requestOlder();
      f.receive({
        ...initial([row(base + 1, "Message 1")], { generation, batchId: id(`lp${round}`) }),
        operation: "prepend",
        baseRevision: 1,
        revision: 2,
        anchor: id(base + 2),
        requestId: asked()!.requestId,
        olderCursor: id(`above${round}`),
      });
      // Near the top, the list asks for the next page by itself.
      if (!f.view.requestOlder()) break;
      const before = refreshed(f);
      f.receive({
        type: "conversation.history.end",
        subscriptionId: SUB,
        generation,
        requestId: asked()!.requestId,
        reason: "changed",
      });
      if (refreshed(f) === before) break;
      f.clear(`loop-clear${round}`);
    }
    expect(refreshed(f)).toBe(2);
    expect(f.view.snapshot.entries.map((entry) => entry.text)).toEqual(["Message 1", "Message 2"]);
    expect(f.view.snapshot).toMatchObject({ historyStatus: "unavailable", canRequestOlder: true });
  });

  it("stops refreshing when the same older page is lost every time", () => {
    const chat = id("chat");
    const f = fixture({ entries: Array.from({ length: 9 }, (_, i) => row(i + 1)), chat });
    const refreshes = () =>
      f.frames.filter((frame) => frame.type === "conversation.refresh").length;
    for (let round = 0; round < 8; round++) {
      const generation = id(`round${round}`);
      const base = 1000 * (round + 1);
      const fresh = (n: number) => row(base + n, `Message ${n}`);
      f.receive(initial([fresh(7), fresh(8), fresh(9)], { generation, batchId: id(`b${round}`) }));
      f.receive({ type: "conversation.status", subscriptionId: SUB, state: "ready", chat });
      const first = gets(f).at(-1) as { requestId: string };
      f.receive({
        ...initial([fresh(4), fresh(5), fresh(6)], { generation, batchId: id(`p${round}`) }),
        operation: "prepend",
        baseRevision: 1,
        revision: 2,
        anchor: id(base + 7),
        requestId: first.requestId,
        olderCursor: id(`next${round}`),
      });
      const second = gets(f).at(-1) as { requestId: string };
      const before = refreshes();
      f.receive({
        type: "conversation.history.end",
        subscriptionId: SUB,
        generation,
        requestId: second.requestId,
        reason: "changed",
      });
      if (refreshes() === before) break;
      f.clear(`c${round}`);
    }
    expect(refreshes()).toBe(2);
    expect(f.view.snapshot.entries).toHaveLength(9);
    // The owner can still ask, once per tap, and keeps the rows meanwhile.
    expect(f.view.snapshot).toMatchObject({ historyStatus: "unavailable", canRequestOlder: true });
    expect(f.view.requestOlder()).toBe(true);
    expect(refreshes()).toBe(3);
    expect(f.view.snapshot.entries).toHaveLength(9);
    expect(f.view.snapshot.canRequestOlder).toBe(false);
    expect(f.view.requestOlder()).toBe(false);
    expect(refreshes()).toBe(3);
  });
});
