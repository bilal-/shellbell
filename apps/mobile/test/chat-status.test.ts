import { describe, expect, it } from "vitest";
import { chatComposerHold, chatNoneText, chatSwitchNotice } from "../src/conversation/chat-status";

const found = { state: "found" as const, id: "c1", agent: "claude" };
const hold = (overrides: Partial<Parameters<typeof chatComposerHold>[0]>) =>
  chatComposerHold({
    shows: "conversation",
    chat: found,
    waiting: false,
    dimmed: false,
    agent: "claude",
    ...overrides,
  });

describe("chat status", () => {
  it("holds the composer whenever Chat has no found chat to send into", () => {
    expect(hold({})).toBeNull();
    expect(hold({ shows: "terminal", chat: undefined, waiting: true })).toBeNull();
    expect(hold({ waiting: true })).toBe("Answer the question above");
    expect(hold({ shows: "unavailable-banner" })).toBe("Chat unavailable");
    expect(hold({ dimmed: true })).toBe("Opening Claude’s chat…");
    expect(hold({ shows: "opening", chat: { state: "finding", agent: "claude" } })).toBe(
      "Opening Claude’s chat…",
    );
    // Before the computer's first word on this session's chat there is nothing to send into.
    expect(hold({ chat: undefined })).toBe("Opening Claude’s chat…");
  });

  it("says it is waiting to reconnect, not opening, while the connection is paused", () => {
    expect(hold({ dimmed: true, paused: true })).toBe("Waiting to reconnect…");
    expect(hold({ chat: undefined, paused: true })).toBe("Waiting to reconnect…");
    // A chat that can take a message still does; the question card still comes first.
    expect(hold({ paused: true })).toBeNull();
    expect(hold({ waiting: true, paused: true })).toBe("Answer the question above");
  });

  it("names a replaced chat", () => {
    expect(chatSwitchNotice({ agent: "claude" }, { agent: "codex" })).toBe("Now Codex");
    expect(chatSwitchNotice({ agent: "claude" }, { agent: "claude" })).toBe("New conversation");
    expect(chatSwitchNotice(null, {})).toBe("New conversation");
  });

  it("says each reason in plain words", () => {
    expect(chatNoneText("no-history", "claude")).toBe("No chat history for this session yet.");
    expect(chatNoneText("not-started", "claude")).toBe(
      "Claude has no conversation yet. Your first message starts one.",
    );
    expect(chatNoneText("not-supported", "qwen")).toBe("Chat isn’t available for Qwen yet.");
    expect(chatNoneText("lookup-limit", "claude")).toBe(
      "Too many sessions to find this chat right now.",
    );
    expect(chatNoneText("ambiguous", "claude")).toBe("Chat can’t tell which conversation this is.");
    expect(chatNoneText(undefined, "claude")).toBe("Chat isn’t available right now.");
  });
});
