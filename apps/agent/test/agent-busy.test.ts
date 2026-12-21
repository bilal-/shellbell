import { describe, expect, it } from "vitest";
import { agentActivity, antigravityBusy } from "../src/agent-busy.js";

// Synthetic Antigravity screens, laid out as its terminal draws them.
const RULE = "─".repeat(80);
const FOOTER = "◐ Gemini 3 Pro · fast │ ━━── 12% 120k/1M │ demo ⎇ main";
const TRAY = "● Agent(reviewer: Check the parser) · Gemini Neon  Running command · 1m4s";

describe("antigravityBusy", () => {
  it("reads a subagent in the tray under the box, with a draft typed in it", () => {
    const rows = ["● Ran (ls)", "", RULE, "> first line of a draft", "  and its second", RULE];
    expect(antigravityBusy([...rows, TRAY, "↓ 1 more", RULE, FOOTER, "", ""])).toBe(true);
  });

  it("reads the spinner right above the box, with or without its detail and timer", () => {
    for (const spinner of [["⣻  Delegating..."], ["⣟  Running command... 1m 5s", "└ pnpm test"]])
      expect(antigravityBusy(["● Ran (ls)", ...spinner, RULE, "> ", RULE, FOOTER])).toBe(true);
  });

  it("must not read work on an idle screen", () => {
    expect(antigravityBusy(["● Ran (ls)", "", RULE, "> ", RULE, FOOTER])).toBe(false);
    // No box at all, such as a dialog drawn in its place.
    expect(antigravityBusy([TRAY, "⣻  Delegating...", "Allow this command?"])).toBe(false);
    // A spinner-like line with output between it and the box.
    expect(antigravityBusy(["⣻  Delegating...", "done.", RULE, "> ", RULE, FOOTER])).toBe(false);
    expect(antigravityBusy([])).toBe(false);
  });
});

describe("agentActivity", () => {
  const screen = (rows: string[]) => ({
    cursor: { x: 0, y: 0 },
    lines: rows.map((t) => ({ r: [{ t }] })),
  });
  it("tells an idle screen from one that can't say", () => {
    expect(
      agentActivity("agy", screen(["● Ran (ls)", "", RULE, "> ", RULE, FOOTER]) as never),
    ).toBe("idle");
    // Caught half drawn: no input box yet, or no rule under it.
    expect(agentActivity("agy", screen(["● Ran (ls)", "  └ 12 passed"]) as never)).toBe("unknown");
    expect(agentActivity("agy", screen(["● Ran (ls)", RULE, "> "]) as never)).toBe("unknown");
    expect(agentActivity("agy", screen([RULE, "> ", RULE, TRAY]) as never)).toBe("busy");
    // Other agents are never busy by their screen.
    expect(agentActivity("claude", screen(["● Ran (ls)"]) as never)).toBe("idle");
  });
});
