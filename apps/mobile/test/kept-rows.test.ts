import type { ConversationWireEntry } from "@shellbell/protocol";
import { describe, expect, it } from "vitest";
import { lineUp, rekeyed } from "../src/net/kept-rows";

const row = (text: string, more: Partial<ConversationWireEntry> = {}): ConversationWireEntry => ({
  id: text.padStart(22, "0"),
  kind: "assistant",
  text,
  ...more,
});
const rows = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => row(`Row ${from + i}`));

describe("rows kept across a reconnect", () => {
  it("says nothing when the page could carry on from two places", () => {
    const held = ["A", "B", "C", "D"].map((text) => row(text));
    expect(lineUp(held, [row("D"), row("C"), row("D")])).toBeNull();
    // An older page settles it.
    const whole = ["A", "B", "C", "D", "C", "D"].map((text) => row(text));
    expect(lineUp(held, whole)).toMatchObject({ above: 0 });
    expect(lineUp(held, whole.slice(2))).toMatchObject({ above: 2 });
  });
  it("learns new keys only from a row that is the same", () => {
    const call = row("Bash", { kind: "tool-call", link: "old" });
    const result = row("Result", { kind: "tool-result", link: "old" });
    const now = { ...result, link: "new" };
    expect(rekeyed([call], [[result, now]])[0]!.link).toBe("new");
    expect(rekeyed([call], [[result, { ...now, text: "Another result" }]])[0]!.link).toBe("old");
  });

  it("doesn't take a repeated exchange far down the page for the start of a short chat", () => {
    const said = [row("continue", { kind: "user" }), row("Continuing.")];
    const held = [...said, ...rows(2, 20)];
    expect(lineUp(held, [...rows(50, 70), ...said, ...rows(72, 100)])).toBeNull();
    // The whole chat really is further down, after the same exchange said once more.
    const line = lineUp(held, [...rows(50, 55), ...said, ...rows(60, 70), ...held]);
    expect(line?.above).toBe(0);
    expect(line?.rowOf(17)).toBe(held[0]);
    // A short match at the top doesn't hide the whole chat further down.
    const chat = [...rows(0, 2), ...said, ...rows(4, 10)];
    const whole = lineUp(chat, [...said, ...rows(50, 52), ...chat]);
    expect(whole?.above).toBe(0);
    expect(whole?.rowOf(4)).toBe(chat[0]);
    // Said twice further down, the later one is it.
    expect(lineUp(said, [...rows(50, 52), ...said, ...rows(60, 62), ...said])?.rowOf(6)).toBe(
      said[0],
    );
  });
});
