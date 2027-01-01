import { generateIdentity } from "@shellbell/protocol";
import { describe, expect, it } from "vitest";
import { chatNames } from "../src/conversation/chat-names.js";

describe("chat names", () => {
  const chat = "11111111-1111-4111-8111-111111111111";

  it("stay the same when the service starts again, and tell chats apart", () => {
    const identity = generateIdentity();
    const name = chatNames(identity)(chat);
    expect(chatNames(identity)(chat)).toBe(name);
    expect(chatNames(identity)("another chat")).not.toBe(name);
  });

  it("differ on another computer, and show nothing of the agent's id", () => {
    const name = chatNames(generateIdentity())(chat);
    expect(chatNames(generateIdentity())(chat)).not.toBe(name);
    expect(name).toMatch(/^[\w-]{22}$/);
    expect(name).not.toContain("1111");
  });
});
