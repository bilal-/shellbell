import { describe, expect, it } from "vitest";
import { antigravityBusy } from "../src/agent-busy.js";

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
