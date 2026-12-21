import { describe, expect, it } from "vitest";
import { turnHaptic } from "../src/conversation/activity";
import {
  advanceTail,
  changedLines,
  LIVE_TAIL_LINES,
  newTailMemory,
  nextTail,
  outputRows,
  PRIVATE_LINES_MAX,
} from "../src/conversation/liveTail";

describe("running step's live tail", () => {
  it("keeps only lines the terminal just printed, without the agent's own chrome", () => {
    const before = [
      "⏺ Bash(npm test)",
      "",
      "✻ Testing… (3s · esc to interrupt)",
      "╭────╮",
      "│ > │",
    ];
    const after = [
      "⏺ Bash(npm test)",
      "  PASS src/a.test.ts",
      "✻ Testing… (4s · esc to interrupt)",
      "╭────╮",
      "│ > │",
    ];
    expect(changedLines(before, after)).toEqual(["PASS src/a.test.ts"]);
    // The first screen seen is not news.
    expect(changedLines(null, after)).toEqual([]);
  });

  it("never shows the agent's spinner, timers, footer or tray of background agents", () => {
    const box = ["────────────", "> ", "────────────"];
    const before = [
      "⏺ Read(evidence/mt.png)",
      "  ⎿  Running… (27s · 6 lines)",
      "✶ Infusing… (34s · ↓ 480 tokens)",
      ...box,
      "  ⏵⏵ accept edits on · 2 background tasks ·",
      "○ general-purpose (+1)   Running typecheck",
    ];
    const after = [
      "⏺ Read(evidence/mt.png)",
      "  ⎿  Running… (28s · 7 lines)",
      "✶ Infusing… (35s · ↓ 494 tokens)",
      ...box,
      "  ⏵⏵ accept edits on · 3 background tasks ·",
      "○ general-purpose (+1)   Running typechec…",
    ];
    expect(changedLines(before, after)).toEqual([]);
    // A wrapped timer alone on its row is chrome too.
    expect(changedLines(["(27s · 6 lines)"], ["(28s · 7 lines)"])).toEqual([]);
    expect(outputRows(after)).toEqual(after.slice(0, 3));
  });

  it("keeps output that only looks like chrome", () => {
    const lines = [
      "Tests passed (3s)",
      "> quoted line from a file",
      "● Running command in the reply",
      "- a bullet list item",
    ];
    // (A prompt-like line was always left out of the tail itself.)
    expect(changedLines(["", "", "", ""], lines)).toEqual([lines[0], lines[2], lines[3]]);
    // A quote with no box rule beside it doesn't cut the screen.
    expect(outputRows(lines)).toEqual(lines);
  });

  it("shows the latest three, and keeps its identity while nothing changes", () => {
    let tail: readonly string[] = [];
    for (const line of ["one", "two", "three", "four"]) tail = nextTail(tail, [line]);
    expect(tail).toEqual(["two", "three", "four"]);
    expect(tail).toHaveLength(LIVE_TAIL_LINES);
    expect(nextTail(tail, [])).toBe(tail);
    expect(nextTail(tail, ["four"].slice(1))).toBe(tail);
  });

  it("shows a running Claude shell command's activity once, without its echo, hint or header", () => {
    // Synthetic screen of Claude Code running `sleep 40`, as it redraws every second.
    const box = ["────────────", "> ", "────────────"];
    const screen = (s: number) => [
      "⏺ Bash(sleep 40)",
      `  ⎿  $ sleep 40 (${s}s)`,
      "     (ctrl+b to run in background)",
      `🟨 Waiting 40 seconds · ${s - 1}s`,
      "",
      `Waiting 40 seconds · ${s - 1}s`,
      `✽ Choreographing… (${s + 2}s · ↓ 104 tokens)`,
      ...box,
    ];
    const memory = newTailMemory();
    const at = (rows: string[]) =>
      advanceTail(memory, { rows, private: false, working: true, step: "bash-1", claude: true });
    at(["", "", "", "", "", "", "", ...box]);
    let tail: readonly string[] = [];
    for (let s = 9; s <= 25; s++) tail = at(screen(s));
    expect(tail).toEqual(["Waiting 40 seconds"]);
    // The same, with the call line in Claude's newer words.
    const fresh = newTailMemory();
    advanceTail(fresh, { rows: ["", "", ""], private: false, working: true, step: "b" });
    expect(
      advanceTail(fresh, {
        rows: ["⏺ Wait 40 seconds", "  ⎿  $ sleep 40 (9s)", "     (ctrl+b to run in background)"],
        private: false,
        working: true,
        step: "b",
        claude: true,
      }),
    ).toEqual([]);
  });

  it("keeps output that only looks like a command echo, a hint or a timed activity", () => {
    const lines = [
      "$ echo hi",
      "press ctrl+b to run in background, or wait",
      "Build · release",
      "took 24s",
      "✓ Waiting room ready · 3 guests",
    ];
    expect(changedLines(["", "", "", "", ""], lines)).toEqual(lines);
    // A timed line keeps its words, and an ordinary symbol before them.
    expect(changedLines([""], ["● Compiling · 3s"], { claude: true })).toEqual(["● Compiling"]);
  });

  it("shows a line once however often it is redrawn or scrolled", () => {
    // A row redrawn with the same words, a timer ticking, isn't news.
    expect(changedLines(["a", "b · 3s"], ["a", "b · 4s"], { claude: true })).toEqual([]);
    // Output scrolling up a row shows only what was printed at the bottom.
    expect(changedLines(["a", "b", "c"], ["b", "c", "d"])).toEqual(["d"]);
    const tail = ["a", "b"];
    expect(nextTail(tail, [])).toBe(tail);
    expect(nextTail(tail, ["b"])).toBe(tail);
  });

  it("shows a line printed again as the newest, the way the terminal shows it", () => {
    const memory = newTailMemory();
    const at = (rows: string[]) =>
      advanceTail(memory, { rows, private: false, working: true, step: "s" });
    at(["", "", "", ""]);
    at(["Connecting", "", "", ""]);
    at(["Connecting", "Connected", "", ""]);
    at(["Connecting", "Connected", "Disconnected", ""]);
    expect(at(["Connecting", "Connected", "Disconnected", "Connecting"])).toEqual([
      "Connected",
      "Disconnected",
      "Connecting",
    ]);
  });

  it("shows a repeat printed as the output scrolls", () => {
    expect(
      changedLines(
        ["Connecting", "Connected", "Disconnected"],
        ["Connected", "Disconnected", "Connecting"],
      ),
    ).toEqual(["Connecting"]);
  });

  it("keeps other agents' output whole, and Claude's own message and tool output too", () => {
    const lines = ["⏺ The migration failed", "Integration tests · 12s", "$ test (3s)"];
    expect(changedLines(["", "", ""], lines)).toEqual(lines);
    expect(changedLines(["", "", ""], lines, { claude: true })).toEqual([
      "⏺ The migration failed",
      "Integration tests",
    ]);
    // Indented under a tool, a timed line is the tool's output, kept whole even for Claude.
    expect(changedLines([""], ["     Integration tests · 12s"], { claude: true })).toEqual([
      "Integration tests · 12s",
    ]);
    // Must fire: Claude's own call header, which the step row already says.
    expect(changedLines(["", ""], ["⏺ Bash(npm test)", "  ⎿  PASS"], { claude: true })).toEqual([
      "⎿  PASS",
    ]);
  });

  it("shortens a very long line", () => {
    const [line] = changedLines([""], ["x".repeat(500)]);
    expect(line).toHaveLength(160);
    expect(line!.endsWith("…")).toBe(true);
  });
});

describe("turn haptic", () => {
  const state = (working: boolean, waiting = false) => ({ working, waiting });
  it("taps when the agent finishes a turn or starts waiting for you", () => {
    expect(turnHaptic(state(true), state(false))).toBe(true);
    expect(turnHaptic(state(true), state(false, true))).toBe(true);
    expect(turnHaptic(state(false), state(false, true))).toBe(true);
  });
  it("stays quiet otherwise", () => {
    expect(turnHaptic(state(false), state(true))).toBe(false);
    expect(turnHaptic(state(false), state(false))).toBe(false);
    expect(turnHaptic(state(true), state(true))).toBe(false);
    expect(turnHaptic(state(false, true), state(false, true))).toBe(false);
  });
});

describe("the live tail while the screen is private", () => {
  it("never shows a secret's echo, however many private lines came before it", () => {
    const memory = newTailMemory();
    const at = (rows: string[], hidden: boolean) =>
      advanceTail(memory, { rows, private: hidden, working: true, step: "step-1" });
    at(["prompt"], false);
    // A long private stretch earlier on this screen.
    for (let i = 0; i <= PRIVATE_LINES_MAX; i++) at([`private line ${i}`], true);
    // A secret sent: its echo is on screen while the screen is private.
    at(["prompt", "hunter2-echo"], true);
    // The hold ends; the output scrolls the echo to another row.
    expect(at(["hunter2-echo", "PASS"], false)).toEqual(["PASS"]);
    expect(at(["PASS", "hunter2-echo", "done"], false)).not.toContain("hunter2-echo");
  });

  it("shows nothing while private, and starts afresh for a new step", () => {
    const memory = newTailMemory();
    const at = (rows: string[], hidden: boolean, step = "step-1") =>
      advanceTail(memory, { rows, private: hidden, working: true, step });
    at(["a"], false);
    expect(at(["b"], false)).toEqual(["b"]);
    expect(at(["c"], true)).toEqual([]);
    expect(at(["d"], false)).toEqual(["d"]);
    expect(at(["e"], false, "step-2")).toEqual(["e"]);
    expect(
      advanceTail(memory, { rows: ["f"], private: false, working: false, step: null }),
    ).toEqual([]);
  });
});
