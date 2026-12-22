import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentActivity,
  antigravityBusy,
  codexActivity,
  screenActivity,
} from "../src/agent-busy.js";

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

describe("screenActivity on real tmux screens", () => {
  const SCREENS = join(import.meta.dirname, "fixtures/agent-screens");
  const PROMPTS = join(
    import.meta.dirname,
    "../../../packages/protocol/test/fixtures/prompt-screens",
  );
  const rows = (dir: string, name: string) =>
    readFileSync(join(dir, name), "utf8").replace(/\n$/, "").split("\n");
  const screen = (lines: readonly string[]) =>
    ({ cursor: { x: 0, y: 0 }, lines: lines.map((t) => ({ r: [{ t }] })) }) as never;
  const CODEX_IDLE = rows(SCREENS, "codex-0.173-idle.txt");
  const AGY_IDLE = rows(SCREENS, "agy-1.6.1-idle.txt");
  /** The idle screen with `extra` drawn right above Codex's input row and its blank line. */
  const codexWith = (...extra: string[]) => {
    const prompt = CODEX_IDLE.findIndex((row) => row.startsWith("› "));
    return [...CODEX_IDLE.slice(0, prompt - 1), ...extra, "", ...CODEX_IDLE.slice(prompt)];
  };
  const SHELL = ["Last login: Mon Dec 21 09:00:00 on ttys001", "user@host ~/projects/example % "];

  it("reads Codex idle at its prompt", () => {
    expect(codexActivity(CODEX_IDLE)).toBe("idle");
    expect(screenActivity("codex", screen(CODEX_IDLE))).toBe("idle");
  });

  it("reads Codex working while its status and timer show, with queued messages under it", () => {
    for (const status of [
      "• Working (0s • esc to interrupt)",
      "◦ Inspecting the parser (1m 05s • esc to interrupt)",
      "• Working (1h 02m 03s • esc to interrupt) · 1 background terminal running",
      // What it does now can hold parentheses of its own.
      "• Running tests (vitest) (8s • esc to interrupt)",
    ])
      expect(codexActivity(codexWith(status)), status).toBe("busy");
    expect(
      codexActivity(codexWith("• Working (8s • esc to interrupt)", "", "  ↳ and run the tests")),
    ).toBe("busy");
  });

  it("must not read Codex working from its conversation", () => {
    // An answer that talks about interrupting, right above the input row.
    expect(codexActivity(rows(PROMPTS, "codex-0.173-reply-esc-mention.txt"))).toBe("idle");
    // A finished status quoted in an answer's body, under the answer's own first row.
    expect(
      codexActivity(codexWith("• Here is what it showed:", "  • Working (5s • esc to interrupt)")),
    ).toBe("idle");
    // An answer's row that ends in a time, with or without a bullet, is no status.
    expect(codexActivity(codexWith("Ran the tests (12s)"))).toBe("idle");
    expect(codexActivity(codexWith("• All 42 tests passed (12s)"))).toBe("idle");
    expect(codexActivity(codexWith("• Build succeeded (1m 05s)"))).toBe("idle");
    // A row the conversation drew under the input row: it's no longer the input row.
    expect(codexActivity([...codexWith("• Working (3s • esc to interrupt)"), "• later"])).toBe(
      "unknown",
    );
  });

  it("reads Antigravity idle at its input box, and working with its spinner over it", () => {
    expect(screenActivity("agy", screen(AGY_IDLE))).toBe("idle");
    const rule = AGY_IDLE.findIndex((row) => row.startsWith("────"));
    const working = [
      ...AGY_IDLE.slice(0, rule),
      "⣟  Running command... 5s",
      ...AGY_IDLE.slice(rule),
    ];
    expect(screenActivity("agy", screen(working))).toBe("busy");
    // A long label, and several detail rows under it.
    const long = "⣟  Reading apps/agent/test/fixtures/agent-screens/agy-1.6.1-idle.txt... 5s";
    const details = ["└ one", "└ two", "└ three", "└ four", "└ five"];
    const busier = [...AGY_IDLE.slice(0, rule), long, ...details, ...AGY_IDLE.slice(rule)];
    expect(screenActivity("agy", screen(busier))).toBe("busy");
  });

  it("must not read a Codex dialog or picker as Codex at its prompt", () => {
    // Its highlighted numbered choice is drawn with the input row's `›`.
    expect(codexActivity(rows(PROMPTS, "codex-0.173-exec-curl.txt"))).toBe("unknown");
    expect(codexActivity(rows(PROMPTS, "codex-0.172.0-exec.txt"))).toBe("unknown");
    // A draft typed as one numbered line is still the input row.
    const prompt = CODEX_IDLE.findIndex((row) => row.startsWith("› "));
    const draft = CODEX_IDLE.map((row, i) => (i === prompt ? "› 1. Move the shared flags" : row));
    expect(codexActivity(draft)).toBe("idle");
    const last = CODEX_IDLE.map((row, i) => (i === prompt ? "› 3. Delete the old script" : row));
    expect(codexActivity(last)).toBe("idle");
    // A numbered draft over several lines, with Codex's footer under it, is the input row too.
    const several = [
      ...CODEX_IDLE.slice(0, prompt),
      "› 1. Move the shared flags",
      "  2. Keep the wrappers",
      "  3. Delete the old script",
      ...CODEX_IDLE.slice(prompt + 1),
    ];
    expect(codexActivity(several)).toBe("idle");
  });

  it("must not read a Codex dialog or picker as idle with its last choice highlighted", () => {
    /** The screen with the highlight moved to choice `n`, as the arrow keys move it. */
    const highlight = (lines: readonly string[], n: number) =>
      lines.map((row) => {
        const choice = /^(?:\u203a| ) (\d)\. (.*)$/u.exec(row);
        if (!choice) return row;
        return `${choice[1] === String(n) ? "\u203a" : " "} ${choice[1]}. ${choice[2]}`;
      });
    for (const name of ["codex-0.173-exec-curl.txt", "codex-0.173-rate-limit-model.txt"]) {
      const screen = rows(PROMPTS, name);
      for (const n of [1, 2, 3])
        expect(codexActivity(highlight(screen, n)), `${name} ${n}`).toBe("unknown");
    }
    // A picker with no numbers, its hint under it.
    expect(
      codexActivity([
        "  Select Model",
        "\u203a gpt-6 (current)",
        "  gpt-6-luna",
        "",
        "  Press enter to confirm or esc to go back",
      ]),
    ).toBe("unknown");
  });

  it("must not read a shell prompt as an agent at its prompt", () => {
    expect(screenActivity("codex", screen(SHELL))).toBe("unknown");
    // A shell whose own prompt is `›`, as Codex starts and before it draws.
    expect(codexActivity(["~/projects/example on main", "› codex"])).toBe("unknown");
    expect(screenActivity("agy", screen(SHELL))).toBe("unknown");
    // Agents with no screen reader here, and no agent at all, say nothing.
    expect(screenActivity("claude", screen(CODEX_IDLE))).toBeNull();
    expect(screenActivity(undefined, screen(AGY_IDLE))).toBeNull();
  });
});
