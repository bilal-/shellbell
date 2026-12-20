import { describe, expect, it } from "vitest";
import {
  footerLine,
  formatElapsed,
  readAgentFooter,
  readAgentStatus,
  readBackgroundCount,
  readRunningTray,
} from "../src/conversation/agentStatus";
import { runningNow } from "../src/conversation/conversation-rows";

/** A Claude Code screen while it works: transcript above, its box and hints below. */
const CLAUDE_WORKING = [
  "⏺ I'll run the tests after the edit.",
  "",
  "⏺ Bash(npm test)",
  "  ⎿  Running…",
  "",
  "✻ Cogitating… (12s · ↑ 1.2k tokens · esc to interrupt)",
  "",
  "╭──────────────────────────────────────────────────────────╮",
  "│ >                                                        │",
  "╰──────────────────────────────────────────────────────────╯",
  "  ? for shortcuts",
];

describe("Claude Code's status line", () => {
  it("reads the verb, its timer and the token count", () => {
    expect(readAgentStatus("claude", CLAUDE_WORKING)).toEqual({
      label: "Cogitating…",
      seconds: 12,
      detail: "↑ 1.2k tokens",
    });
  });

  it("reads each spinner frame and longer timers", () => {
    for (const glyph of ["·", "✢", "✳", "✶", "✻", "✽", "*"])
      expect(readAgentStatus("claude", [`${glyph} Pondering… (1m 5s · esc to interrupt)`])).toEqual(
        { label: "Pondering…", seconds: 65, detail: null },
      );
    expect(readAgentStatus("claude", ["✽ Thinking… (esc to interrupt)"])).toEqual({
      label: "Thinking…",
      seconds: null,
      detail: null,
    });
  });

  it("returns nothing when unsure", () => {
    for (const line of [
      // A spinner without its hint or timer, such as one left above a permission prompt.
      " ✻ Running tests…",
      "✻ Cogitating (12s · esc to interrupt)",
      "Cogitating… (12s · esc to interrupt)",
      "✻ Cogitating… (see the docs)",
      "⏺ Done. (12s · esc to interrupt) was printed by a test",
    ])
      expect(readAgentStatus("claude", [line]), line).toBeNull();
    // Too far above the bottom of the screen to be the live line.
    expect(
      readAgentStatus("claude", ["✻ Cogitating… (12s · esc to interrupt)", ...Array(20).fill("x")]),
    ).toBeNull();
  });
});

describe("Claude Code's API retry line", () => {
  const retry = "  ⎿  API Error (Overloaded) · Retrying in 7 seconds… (attempt 3/10)";
  it("reads it under the spinner as a problem, shown with the status", () => {
    expect(
      readAgentStatus("claude", [
        "✻ Cogitating… (12s · esc to interrupt)",
        retry,
        "",
        "╭────╮",
        "│ >  │",
        "╰────╯",
      ]),
    ).toEqual({
      label: "Cogitating…",
      seconds: 12,
      detail: null,
      problem: "API Error (Overloaded) · Retrying in 7 seconds… (attempt 3/10)",
    });
  });
  it("still says so when the spinner line can't be read", () => {
    expect(readAgentStatus("claude", [retry])).toEqual({
      label: "Retrying…",
      seconds: null,
      detail: null,
      problem: "API Error (Overloaded) · Retrying in 7 seconds… (attempt 3/10)",
    });
  });
  it("leaves lines that only mention an API error alone", () => {
    for (const line of ["⏺ The API Error · Retrying section of the docs", "API Error: 529"])
      expect(readAgentStatus("claude", [line]), line).toBeNull();
  });
});

describe("Codex's status line", () => {
  it("reads its working line, old and new", () => {
    expect(readAgentStatus("codex", ["• Working (8s • esc to interrupt)", "", "› "])).toEqual({
      label: "Working",
      seconds: 8,
      detail: null,
    });
    expect(readAgentStatus("codex", ["Working (34s, esc to interrupt)"])).toEqual({
      label: "Working",
      seconds: 34,
      detail: null,
    });
  });

  it("needs the interrupt hint", () => {
    expect(readAgentStatus("codex", ["• Working (8s)"])).toBeNull();
    expect(readAgentStatus("codex", ["• Ran cargo fmt"])).toBeNull();
  });
});

/** A synthetic Antigravity screen while it works: its live line, box, tray of agents, footer. */
const RULE = "─".repeat(60);
const AGY_WORKING = [
  "○ Thought for 7.1s (Checking which tests cover the parser…)",
  "● Bash(npm test)",
  "● Invoke 1 subagent (ctrl+o to expand)",
  "⣻  Delegating...",
  "└ Run: npm test (up to 5m) to check the parser change.",
  RULE,
  ">",
  RULE,
  "  ● helper(Role: review the parser) · Gemini Flash  Reading file · 5s",
  "  ● [12:23:26] cron (7,22,37,52 * * * *) running",
  RULE,
  "◐ Gemini 3 Pro · High │ ━━━━── 74% 375k/1M │ ~/src/app ⎇ main *3 │ someone@example.com · Pro │ ⚡2",
];

describe("Antigravity's live line and footer", () => {
  it("reads the live line above its box, with the session's timer", () => {
    expect(readAgentStatus("agy", AGY_WORKING)).toEqual({
      label: "Delegating…",
      seconds: null,
      detail: null,
    });
    // Right above the box, and every spinner frame.
    for (const glyph of ["⠋", "⣽", "⢿"])
      expect(
        readAgentStatus("agy", [`${glyph}  Prioritizing amendments…`, RULE, ">", RULE]),
      ).toEqual({ label: "Prioritizing amendments…", seconds: null, detail: null });
  });

  it("reads the live line's own timer when it shows one", () => {
    expect(readAgentStatus("agy", ["⣟  Thinking... 5s", RULE, ">", RULE])).toEqual({
      label: "Thinking…",
      seconds: 5,
      detail: null,
    });
    expect(readAgentStatus("agy", ["⣟  Delegating... 1m 5s", RULE])).toMatchObject({
      seconds: 65,
    });
    // Anything else after the dots, or no box, isn't the live line.
    expect(readAgentStatus("agy", ["⣟  Thinking... later", RULE])).toBeNull();
    expect(readAgentStatus("agy", ["⣟  Thinking... 5 apples", RULE])).toBeNull();
    expect(readAgentStatus("agy", ["⣟  Thinking... 5s"])).toBeNull();
  });

  it("leaves a spinner-like line that isn't right above the box alone", () => {
    // In the transcript, with prose under it.
    expect(
      readAgentStatus("agy", ["⣻  Delegating...", "Some prose the agent wrote.", RULE, ">", RULE]),
    ).toBeNull();
    // No box at all, no ellipsis, too long, or another agent's screen.
    expect(readAgentStatus("agy", ["⣻  Delegating..."])).toBeNull();
    expect(readAgentStatus("agy", ["⣻  Delegating", RULE])).toBeNull();
    expect(readAgentStatus("agy", [`⣻  ${"x".repeat(60)}...`, RULE])).toBeNull();
    expect(readAgentStatus("claude", AGY_WORKING)).toBeNull();
    expect(readAgentStatus("agy", ["✻ Cogitating… (12s · esc to interrupt)", RULE])).toBeNull();
  });

  it("reads the model, context and branch from its footer, and nothing else", () => {
    const footer = readAgentFooter("agy", AGY_WORKING);
    expect(footer).toEqual({
      model: "Gemini 3 Pro · High",
      context: "74% (375k/1M)",
      branch: "main",
    });
    expect(footerLine(footer)).toBe("Gemini 3 Pro · High · 74% context (375k/1M) · ⎇ main");
    expect(JSON.stringify(footer)).not.toContain("example.com");
    // A footer without a branch still reads.
    expect(footerLine(readAgentFooter("agy", ["○ Gemini Flash │ ━── 9% 90k/1M │ ~/x"]))).toBe(
      "Gemini Flash · 9% context (90k/1M)",
    );
  });

  it("reads no footer from a table row, an older screen line or another agent", () => {
    expect(readAgentFooter("agy", ["│ name │ 74% 375k/1M │ main │"])).toBeNull();
    expect(readAgentFooter("agy", ["◐ Gemini │ no gauge here │ ⎇ main"])).toBeNull();
    // Only the last few rows can be the footer.
    expect(readAgentFooter("agy", [AGY_WORKING.at(-1)!, "a", "b", "c", "d"])).toBeNull();
    expect(readAgentFooter("claude", AGY_WORKING)).toBeNull();
    expect(footerLine(null)).toBeNull();
  });
});

describe("other agents", () => {
  it("have no reader yet, so the bar falls back to the session's state", () => {
    expect(readAgentStatus("gemini", ["✦ Working (34s, esc to interrupt)"])).toBeNull();
    expect(readAgentStatus(undefined, CLAUDE_WORKING)).toBeNull();
    expect(readAgentStatus("constructor", CLAUDE_WORKING)).toBeNull();
  });
});

it("formats elapsed time steadily", () => {
  expect(formatElapsed(0)).toBe("0s");
  expect(formatElapsed(12.9)).toBe("12s");
  expect(formatElapsed(65)).toBe("1m 05s");
  expect(formatElapsed(3725)).toBe("1h 02m");
  expect(formatElapsed(-3)).toBe("0s");
});

describe("readBackgroundCount", () => {
  // The bottom of a real Claude Code 2.1.353 screen with two background shells and a
  // background subagent running; the account line is replaced.
  const claude = [
    "⏺ STARTED",
    "",
    "✻ Waiting for 1 background agent to finish",
    "",
    "────────────────────────────────────────",
    "❯ ",
    "────────────────────────────────────────",
    "  someone@example.com · Opus 5.5 · probe · ctx 15% (2/1M)",
    "  ⏵⏵ bypass permissions on · 3 background tasks · ← 1 agent · ↓ to manage",
    "  ⏺ main",
    "  ◯ general-purpose  Sleep 60 then reply done        23s · ↓ 42.6k tokens",
  ];

  it("reads Claude Code's mode line count", () => {
    expect(readBackgroundCount("claude", claude)).toBe(3);
    expect(readBackgroundCount("claude", ["  ⏵⏵ accept edits on · 1 background task"])).toBe(1);
  });

  it("reads Codex's background terminal footer", () => {
    expect(
      readBackgroundCount("codex", ["", "  2 background terminals running · /ps to view", "› "]),
    ).toBe(2);
  });

  it("reads nothing when the footer says nothing, or the words are prose", () => {
    expect(readBackgroundCount("claude", ["  ⏵⏵ bypass permissions on · ← 1 agent"])).toBeNull();
    expect(
      readBackgroundCount("claude", ["I started 3 background tasks for the build earlier."]),
    ).toBeNull();
    expect(
      readBackgroundCount("codex", ["We had 2 background terminals running before."]),
    ).toBeNull();
    expect(readBackgroundCount("agy", claude)).toBeNull();
  });
});

describe("agy's tray of running work", () => {
  const tray = [
    "● Agent(red-teamer: Audit #160 …) · Gemini Neon  Running command · 6m14s",
    "● Agent(investigator) · Gemini Neon",
    "● [12:23:26] cron (every 20 minutes) running",
  ];

  it("reads each subagent and schedule, with its activity and time", () => {
    expect(readRunningTray("agy", ["✦ Working on it.", ...tray])).toEqual([
      {
        title: "Subagent · red-teamer — Audit #160 …",
        activity: "Running command",
        seconds: 374,
        match: "redteamer",
      },
      { title: "Subagent · investigator", match: "investigator" },
      { title: "Schedule · cron (every 20 minutes)", match: "cronevery20minutes" },
    ]);
  });

  it("reads a title with brackets of its own, even one the tray cut open", () => {
    expect(
      readRunningTray("agy", [
        "● Agent(civic-researcher: Civic Researcher (Dat...) · Gemini Neon  Initial numerical checks · 9m12s",
        "● Agent(fact-checker: Bulletproofing (round 2)) · Gemini Neon  Reading files",
        "● Agent(fixer: Fix (a) bug) · Gemini Flash",
      ]),
    ).toEqual([
      {
        title: "Subagent · civic-researcher — Civic Researcher (Dat...",
        activity: "Initial numerical checks",
        seconds: 552,
        match: "civicresearcher",
      },
      {
        title: "Subagent · fact-checker — Bulletproofing (round 2)",
        activity: "Reading files",
        match: "factchecker",
      },
      { title: "Subagent · fixer — Fix (a) bug", match: "fixer" },
    ]);
    // Prose with brackets and a dot after them is still not a tray line.
    expect(
      readRunningTray("agy", [
        "● Agent(red-teamer) started (the audit) · now",
        "● Agent(red-teamer) finished · see the report",
        "● Agent(build) · done",
      ]),
    ).toBeNull();
  });

  it("never reads a reply's words or lists as running work", () => {
    const reply = [
      "● Running command npm test",
      "● Agent(red-teamer) started the audit",
      "• Agent(red-teamer: Audit) · Gemini Neon  Running command",
      "- cron (every 20 minutes) running",
      "● cron (every 20 minutes) running",
      "  1. Track A: data-integrity-red-teamer running Audit #160",
    ];
    expect(readRunningTray("agy", reply)).toBeNull();
    // Other agents have no tray read this way, whatever their screen says.
    expect(readRunningTray("claude", tray)).toBeNull();
    expect(readRunningTray(undefined, tray)).toBeNull();
  });

  it("joins the tray to recorded work by role or schedule, and drops what finished", () => {
    const work = [
      { key: "a", title: "Subagent · Red Teamer (red-teamer) — Audit #160", at: 1000 },
      { key: "b", title: "Bash · sleep 300", at: 2000 },
    ];
    const items = runningNow(work, readRunningTray("agy", tray));
    expect(items.map((item) => [item.title, item.activity ?? null])).toEqual([
      ["Subagent · Red Teamer (red-teamer) — Audit #160", "Running command"],
      ["Bash · sleep 300", null],
      ["Subagent · investigator", null],
      ["Schedule · cron (every 20 minutes)", null],
    ]);
    // The recorded start wins over the tray's time.
    expect(items[0]).not.toHaveProperty("seconds");
    // Work that finished leaves both the records and the tray, and so the strip.
    expect(runningNow(work.slice(1), readRunningTray("agy", tray.slice(1)))).toHaveLength(3);
    expect(runningNow([], null)).toEqual([]);
    // Ended in Chat's rows while the tray still lists it: dropped, so it leaves with its inline
    // line. Another role's ending drops nothing.
    const ended = ["Subagent · Investigator (investigator) — Draft"];
    expect(runningNow([], readRunningTray("agy", tray), ended).map((i) => i.title)).toEqual([
      "Subagent · red-teamer — Audit #160 …",
      "Schedule · cron (every 20 minutes)",
    ]);
    expect(runningNow([], readRunningTray("agy", tray), ["Subagent · Other — x"])).toHaveLength(3);
  });
});
