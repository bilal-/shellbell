import { describe, expect, it } from "vitest";
import { agyTail, agyTailRows } from "../src/conversation/agyTail";
import { advanceTail, newTailMemory } from "../src/conversation/liveTail";

// Synthetic Antigravity screens, laid out as its terminal draws them.
const RULE = "─".repeat(80);
const BOX_AND_TRAY = [
  RULE,
  "> ",
  RULE,
  "● Agent(reviewer: Check the parser) · Gemini Neon  Running command · 1m4s",
  RULE,
  "◐ Gemini 3 Pro · fast │ ━━── 12% 120k/1M │ demo ⎇ main",
];

function screen(rows: readonly string[], spinner?: string): string[] {
  return [
    "● Ran (ls)",
    "",
    ...rows,
    ...(spinner ? [spinner, "└ uv run python scripts/check_all.py"] : [""]),
    ...BOX_AND_TRAY,
  ];
}

/** The tail the phone shows after each screen in turn, as the session screen builds it. */
function tailAfter(screens: readonly string[][]): readonly string[] {
  const memory = newTailMemory();
  let tail: readonly string[] = [];
  for (const rows of screens)
    tail = agyTail(
      advanceTail(memory, {
        rows: agyTailRows(rows),
        private: false,
        working: true,
        step: "call-1",
      }),
    );
  return tail;
}

describe("Antigravity's live tail", () => {
  it("shows one line for a command as it runs and ends, without its spinner or key hint", () => {
    const cmd = "uv run python scripts/check_all.py";
    const tail = tailAfter([
      screen(["", ""]),
      screen([`○ Running (${cmd}) (ctrl+o to expand)`, ""], "⣟  Running command... 10s"),
      screen([`○ Running (${cmd}) (ctrl+o to expand)`, ""], "⣯  Running command... 10s"),
      screen([`○ Running (${cmd}) (ctrl+o to expand)`, ""], "⣷  Running command... 11s"),
      screen([`● Ran (${cmd}) (ctrl+o to expand)`, ""], "⣾  Thinking..."),
    ]);
    expect(tail).toEqual([`● Ran (${cmd})`]);
  });

  it("matches a row the screen's edge cut to the whole one", () => {
    const tail = tailAfter([
      screen(["", ""]),
      screen(["○ Running (uv run python scripts/invariant_s…", ""]),
      screen(["○ Running (uv run python scripts/invariant_sweep.py) (ctrl+b t…", ""]),
      screen(["● Ran (uv run python scripts/invariant_sweep.py) (ctrl+b …", ""]),
    ]);
    expect(tail).toEqual(["● Ran (uv run python scripts/invariant_sweep.py)"]);
  });

  it("cuts a key hint the screen's edge cut too", () => {
    const tail = tailAfter([
      screen(["", ""]),
      screen(
        ["○ Editing 1 file (LEDGER.jsonl) (ctrl+o …", ""],
        "⢿  Editing 1 file, then 2 subagents are reviewing the ledger and its totals...",
      ),
      screen(["● Edited 1 file (LEDGER.jsonl) (ctrl+o to expand)", ""]),
    ]);
    expect(tail).toEqual(["● Edited 1 file (LEDGER.jsonl)"]);
  });

  it("must not merge different jobs, a subject that only starts another, or plain output", () => {
    const tail = tailAfter([
      screen(["", "", ""]),
      screen(["● Ran (ls)", "● Ran (lsof -i)", "All 12 checks passed (ctrl+o is a key)"]),
    ]);
    expect(tail).toEqual([
      "● Ran (ls)",
      "● Ran (lsof -i)",
      "All 12 checks passed (ctrl+o is a key)",
    ]);
  });

  it("must not merge plain lines that share a bracket, or different operations on one subject", () => {
    expect(agyTail(["Expected (42)", "Received (42)"])).toEqual(["Expected (42)", "Received (42)"]);
    expect(agyTail(["● Read (a.ts)", "● Edited 1 file (a.ts)"])).toEqual([
      "● Read (a.ts)",
      "● Edited 1 file (a.ts)",
    ]);
    // Must fire: one operation's row as it goes, in Antigravity's words.
    expect(agyTail(["○ Editing 1 file (a.ts)", "● Edited 1 file (a.ts)"])).toEqual([
      "● Edited 1 file (a.ts)",
    ]);
    expect(agyTail(["○ Searching (todo)", "● Searched (todo)"])).toEqual(["● Searched (todo)"]);
    // Must not fire: a plain line printed again is the newest state, kept with the one between.
    const retry = ["Connecting", "Disconnected", "Connecting"];
    expect(agyTail(retry)).toBe(retry);
  });

  it("never shows a spinner's detail seen while the screen was private", () => {
    const memory = newTailMemory();
    const at = (rows: string[], hidden: boolean) =>
      advanceTail(memory, {
        rows,
        private: hidden,
        working: true,
        step: "call-1",
        display: agyTailRows,
      });
    at(screen(["", ""]), false);
    // Private input: the detail under the spinner is on screen, though the tail blanks it.
    const detail = ["⣟  Running command... 3s", "└ private detail"];
    at(["● Ran (ls)", "", "", "", ...detail, ...BOX_AND_TRAY], true);
    // The hold ends; the spinner goes and the detail is left in place as the next step starts.
    const after = [
      "● Ran (ls)",
      "",
      "○ Running (make)",
      "",
      "",
      "└ private detail",
      ...BOX_AND_TRAY,
    ];
    expect(agyTail(at(after, false))).toEqual(["○ Running (make)"]);
  });

  it("never shows a private tool row once its key hint is cut, or when privacy began on its screen", () => {
    const memory = newTailMemory();
    const at = (rows: string[], hidden: boolean) =>
      advanceTail(memory, {
        rows,
        private: hidden,
        working: true,
        step: "c",
        display: agyTailRows,
      });
    at(screen(["", ""]), false);
    at(screen(["○ Running (echo s3cret) (ctrl+o to expand)", ""]), true);
    at(screen(["", ""]), true);
    expect(at(screen(["", "○ Running (echo s3cret) (ctrl+o to expand)"]), false)).toEqual([]);
    // Private from a screen already read: the same rows, now private.
    const fresh = newTailMemory();
    const rows = screen(["", "", "x"]);
    advanceTail(fresh, { rows: screen(["", "", ""]), private: false, working: true, step: "c" });
    advanceTail(fresh, { rows, private: false, working: false, step: "c" });
    advanceTail(fresh, { rows, private: true, working: true, step: "c" });
    advanceTail(fresh, { rows: screen(["", "", ""]), private: true, working: true, step: "c" });
    expect(
      advanceTail(fresh, {
        rows: screen(["x", "", "y"]),
        private: false,
        working: true,
        step: "c",
      }),
    ).toEqual(["y"]);
  });

  it("keeps rows in place and leaves rows that aren't the spinner alone", () => {
    const rows = ["⣟  Running command... 10s", "└ detail", "└ output of a tree", "plain"];
    expect(agyTailRows(rows)).toEqual(["", "", "", "plain"]);
    const plain = ["└ src", "⣟not spaced", "plain"];
    expect(agyTailRows(plain)).toEqual(plain);
    const same = ["a", "b"];
    expect(agyTail(same)).toBe(same);
  });
});
