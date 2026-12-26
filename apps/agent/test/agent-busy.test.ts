import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentActivity,
  antigravityBusy,
  claudeDraft,
  codexActivity,
  menuWaiting,
  screenActivity,
  screenVerdict,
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

  describe("in a narrow pane, where Codex wraps its rows", () => {
    /** Words wrapped as Codex wraps them: at most `width` columns, later rows indented. */
    const wrap = (text: string, width: number, indent = "  "): string[] => {
      const out: string[] = [];
      const lead = /^ */.exec(text)![0];
      let row = lead;
      for (const word of text.slice(lead.length).split(" ")) {
        const next = row.trim() ? `${row} ${word}` : `${row}${word}`;
        if (row.trim() && next.length > width) {
          out.push(row);
          row = `${indent}${word}`;
        } else row = next;
      }
      return [...out, row];
    };
    const FOOTER = "GPT-6.2-Astra high · ~/projects/example · main · No changes · Context 0% used";
    /** Codex at its prompt in a pane `width` columns wide, with `above` over its input row. */
    const codexAt = (width: number, above: string[] = [], draft = "Ask Codex to do anything") => [
      "  >_ OpenAI Codex (v0.173.0)",
      "     ~/projects/example",
      "",
      ...wrap(
        "⚠ Heads up, you have less than 5% of your weekly limit left. Run /status for a breakdown.",
        width,
      ),
      "",
      ...above,
      ...(above.length ? [""] : []),
      ...wrap(`› ${draft}`, width),
      "",
      ...wrap(`  ${FOOTER}`, width),
      `  ← for agents · ? for shortcuts${" ".repeat(Math.max(1, width - 57))}⚠ 2 warnings · f2 to view`.slice(
        0,
        width,
      ),
    ];
    const WIDTHS = [40, 60, 80, 100];

    it("reads the real iTerm2 screen at 80 columns idle, its footer on two rows", () => {
      const real = rows(SCREENS, "codex-0.173-idle-80col.txt");
      expect(codexActivity(real)).toBe("idle");
      expect(screenActivity("codex", screen(real))).toBe("idle");
      // As the pane shows it: only its last 25 rows.
      expect(codexActivity(real.slice(-25))).toBe("idle");
    });

    it("reads Codex idle with its footer and placeholder wrapped", () => {
      for (const width of [...WIDTHS, 24]) {
        const lines = codexAt(width);
        expect(codexActivity(lines), lines.join("\n")).toBe("idle");
      }
      // The placeholder itself wraps in a very narrow pane.
      expect(codexAt(20)).toContain("  anything");
      expect(codexActivity(codexAt(20))).toBe("idle");
    });

    it("reads a typed numbered draft as idle, wrapped over several rows", () => {
      for (const width of WIDTHS) {
        const draft = codexAt(
          width,
          [],
          "1. Move the shared flags into the config loader 2. Keep the wrappers",
        );
        expect(codexActivity(draft), String(width)).toBe("idle");
      }
    });

    it("reads Codex working with its status wrapped or clipped", () => {
      const status = "◦ Running the parser tests in packages/protocol (1m 05s • esc to interrupt)";
      for (const width of WIDTHS) {
        // Wrapped, with or without an indent on the rows it wrapped onto.
        for (const indent of ["", "  "]) {
          const lines = codexAt(width, wrap(status, width, indent));
          expect(codexActivity(lines), lines.join("\n")).toBe("busy");
        }
        // With queued messages wrapped under it.
        const queued = wrap("↳ and then run the whole suite again once the parser passes", width);
        expect(codexActivity(codexAt(width, [...wrap(status, width), "", ...queued]))).toBe("busy");
      }
      // Clipped at the pane's edge, after its timer.
      for (const width of [58, 60, 64, 70])
        expect(codexActivity(codexAt(width, [status.slice(0, width)])), String(width)).toBe("busy");
      expect(
        codexActivity(
          codexAt(60, [status.slice(0, 59) + "…", "  └ pnpm -F @shellbell/protocol test"]),
        ),
      ).toBe("busy");
      // Wrapped just before its hint's bullet, and inside its timer.
      expect(
        codexActivity(
          codexAt(50, ["◦ Running the parser tests in packages (1m 05s", "• esc to interrupt)"]),
        ),
      ).toBe("busy");
      expect(
        codexActivity(
          codexAt(50, ["◦ Running the parser tests in packages (1m", "05s • esc to interrupt)"]),
        ),
      ).toBe("busy");
    });

    it("must not read Codex working from a narrow conversation", () => {
      // An answer that names the status, wrapped right after the timer's bullet.
      expect(
        codexActivity(
          codexAt(40, [
            "• While it works Codex shows (5s • esc to",
            "  interrupt) over its input row.",
          ]),
        ),
      ).toBe("idle");
      // An answer whose first row leaves a parenthesis open, wrapped onto the next.
      expect(codexActivity(codexAt(40, ["• All 42 tests passed (in", "  12s)"]))).toBe("idle");
      expect(codexActivity(codexAt(40, ["• Finished (1m", "  05s total)"]))).toBe("idle");
    });

    it("must not read a narrow dialog or picker as idle", () => {
      const exec = rows(PROMPTS, "codex-0.173-exec-curl.txt");
      const hint = exec.findIndex((row) => row.includes("Press enter to confirm"));
      for (const split of [
        ["  Press enter to confirm or esc", "  to cancel"],
        ["  Press enter to", "  confirm or esc to cancel"],
        ["  Press enter", "  to confirm or", "  esc to cancel"],
      ])
        expect(
          codexActivity([...exec.slice(0, hint), ...split, ...exec.slice(hint + 1)]),
          split.join("|"),
        ).toBe("unknown");
      // Its choices wrapped too.
      const choices = [
        "› 1. Yes, proceed (y)",
        "  2. Yes, and don't ask again for commands that",
        "     start with `curl -sI https://example.com` (p)",
        "  3. No, and tell Codex what to do differently",
        "     (esc)",
        "",
        "  Press enter to confirm or esc to cancel",
      ];
      expect(
        codexActivity([
          ...exec.slice(
            0,
            exec.findIndex((r) => r.startsWith("›")),
          ),
          ...choices,
        ]),
      ).toBe("unknown");
      // A picker whose hint wraps so no row of it is the whole hint.
      expect(
        codexActivity([
          "  Select Model",
          "› 1. gpt-6 (current)",
          "  2. gpt-6-luna",
          "",
          "  Press enter to",
          "  confirm or esc to go",
          "  back",
        ]),
      ).toBe("unknown");
      expect(
        codexActivity([
          "  Approaching rate limits",
          "› 1. Switch to gpt-6-luna",
          "  2. Keep current model",
          "  enter select ·",
          "  esc back",
        ]),
      ).toBe("unknown");
    });

    it("reads Antigravity working with its spinner's label wrapped, and not from a lone row", () => {
      const rule = AGY_IDLE.findIndex((row) => row.startsWith("────"));
      const at = (...extra: string[]) => [
        ...AGY_IDLE.slice(0, rule),
        ...extra,
        ...AGY_IDLE.slice(rule),
      ];
      expect(
        antigravityBusy(
          at("⣟  Reading apps/agent/test/fixtures/agent-screens/", "agy-1.6.1-idle.txt... 5s"),
        ),
      ).toBe(true);
      expect(
        antigravityBusy(
          at("⣟  Running command in a very long", "folder name that wraps... 1m 5s", "└ pnpm test"),
        ),
      ).toBe(true);
      // A spinner's row with words under it that don't end as a spinner does.
      expect(antigravityBusy(at("⣻  Delegating to", "the reviewer"))).toBe(false);
      expect(antigravityBusy(at("⣻  Delegating...", "done..."))).toBe(false);
    });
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

describe("screenVerdict", () => {
  const screen = (lines: readonly string[]) => ({
    cursor: { x: 0, y: 0 },
    lines: lines.map((t) => ({ r: t ? [{ t }] : [] })),
  });
  const verdict = (agent: string, lines: readonly string[]) => {
    const v = screenVerdict(agent, screen(lines));
    return v && `${v.activity} ${v.why} ${v.inputRow}`;
  };

  it("says why a Codex screen reads as it does, and where its input row is", () => {
    const footer = "  gpt-5 high · ~/demo";
    expect(verdict("codex", ["• Done.", "", "› Ask Codex to do anything", "", footer])).toBe(
      "idle history-item 2",
    );
    expect(
      verdict("codex", ["• Working (3s • esc to interrupt)", "", "› Ask Codex", "", footer]),
    ).toBe("busy status 2");
    expect(verdict("codex", ["$ codex"])).toBe("unknown no-input-row -1");
    // The input row at the screen's bottom edge, its footer cut off.
    expect(verdict("codex", ["• Done.", "", "› Ask Codex", ""])).toBe("unknown nothing-below 2");
    expect(verdict("codex", ["› Ask Codex", "", "Press enter to confirm or esc to cancel"])).toBe(
      "unknown menu-hint 0",
    );
    expect(verdict("codex", ["› codex", "user@host ~ % "])).toBe("unknown unindented-below 0");
  });

  it("says why an Antigravity screen reads as it does, and nothing for other agents", () => {
    expect(verdict("agy", ["● Ran (ls)", "", RULE, "> ", RULE, FOOTER])).toBe("idle input-box 3");
    expect(verdict("agy", ["⣻  Delegating...", RULE, "> ", RULE, FOOTER])).toBe("busy spinner 2");
    expect(verdict("agy", ["● Ran (ls)", RULE, "> ", RULE, TRAY])).toBe("busy subagent 2");
    expect(verdict("agy", ["● Ran (ls)", RULE, "> "])).toBe("unknown no-box-bottom 2");
    expect(verdict("agy", ["Allow this command?"])).toBe("unknown no-input-box -1");
    expect(screenVerdict("claude", screen(["› hi"]))).toBeNull();
  });
});

describe("menuWaiting", () => {
  const PROMPTS = join(
    import.meta.dirname,
    "../../../packages/protocol/test/fixtures/prompt-screens",
  );
  const fixture = (name: string) =>
    readFileSync(join(PROMPTS, name), "utf8").replace(/\n$/, "").split("\n");
  const screen = (lines: readonly string[]) =>
    ({
      cursor: { x: 0, y: Math.max(0, lines.length - 1) },
      lines: lines.map((t) => ({ r: t ? [{ t }] : [] })),
    }) as never;
  const waiting = (lines: readonly string[]) => menuWaiting(screen(lines));
  const AGY_IDLE = readFileSync(
    join(import.meta.dirname, "fixtures/agent-screens/agy-1.6.1-idle.txt"),
    "utf8",
  )
    .replace(/\n$/, "")
    .split("\n");
  const AGY_RULE = AGY_IDLE.findIndex((row) => row.startsWith("────"));

  it("reads a menu the dialog watch can't read whole, by its hint under it", () => {
    for (const name of [
      "codex-0.173-exec-curl.txt",
      "codex-0.173-rate-limit-model.txt",
      "claude-2.1.353-bash.txt",
      "claude-2.1.353-ask.txt",
      "claude-2.1.353-plan.txt",
      "claude-2.1.353-bash-tall.txt",
    ])
      expect([name, waiting(fixture(name))]).toEqual([name, true]);
    // Its top cut off by a short pane: the choices and the hint are enough.
    expect(waiting(fixture("codex-0.173-exec-curl.txt").slice(-8))).toBe(true);
    // A menu in an Antigravity pane, in place of its input box.
    expect(
      waiting([
        ...AGY_IDLE.slice(0, AGY_RULE),
        "",
        "❯ 1. Allow once",
        "  2. Deny",
        "",
        "Esc to cancel",
      ]),
    ).toBe(true);
  });

  it("must not fire: numbered text that is no menu", () => {
    for (const name of [
      "codex-0.173-reply-numbered-list.txt",
      "codex-0.173-user-numbered-list.txt",
      "codex-0.173-exec-curl-cancelled.txt",
      "claude-2.1.353-user-numbered-list.txt",
      "claude-2.1.353-reply-checklist.txt",
    ])
      expect([name, waiting(fixture(name))]).toEqual([name, false]);
    // A highlighted choice with no hint under it, and a hint with no choice above it.
    expect(waiting(["❯ 1. Yes", "  2. No"])).toBe(false);
    expect(waiting(["1. Yes", "2. No", "Esc to cancel"])).toBe(false);
    expect(waiting([])).toBe(false);
  });

  // A frame caught half drawn, a reply quoting a menu over an input box not drawn yet, reads as
  // a menu by its text alone: `ScreenAgentStates` holds such a read until it stays.
  describe("must not fire on a full-screen Antigravity view (agy)", () => {
    const cases: [string, readonly string[]][] = [
      [
        "a full-screen view of the conversation, its own hint in the footer",
        [
          "● Here is the plan:",
          "",
          "  ❯ 1. Read the parser",
          "    2. Write the tests",
          "    3. Fix what fails",
          "",
          "● Ran (pnpm test)",
          "  └ 12 passed",
          "",
          "● Done: all three steps.",
          "",
          "",
          "",
          "",
          "",
          "↑/↓ to scroll · esc to go back",
        ],
      ],
      [
        "a full-screen view with a long gap between list and hint",
        [
          "  ▸ 1. src/agent-busy.ts",
          "    2. src/screen-agent-states.ts",
          "",
          "",
          "",
          "  Press enter to confirm",
        ],
      ],
    ];
    it.each(cases)("%s", (_name, lines) => {
      expect(screenActivity("agy", screen(lines))).toBe("unknown");
      expect(waiting(lines)).toBe(false);
    });
  });
});

describe("claudeDraft", () => {
  const dir = join(import.meta.dirname, "../../../packages/protocol/test/fixtures/prompt-screens");
  const screen = (rows: string[]) => ({ lines: rows.map((t) => ({ r: [{ t }] })) }) as never;
  const claude = readdirSync(dir).filter((name) => name.startsWith("claude-"));
  // Recorded with no question open; every other Claude recording has one, or is a reply alone.
  const free = [
    "claude-2.1.353-bash-denied-scrollback.txt",
    "claude-2.1.353-user-numbered-list.txt",
  ];

  it.each(claude)("%s", (name) => {
    const rows = readFileSync(join(dir, name), "utf8").split("\n");
    expect(claudeDraft(screen(rows))).toBe(free.includes(name) ? "" : null);
  });

  it("reads a draft of several lines, and no box still half drawn", () => {
    expect(claudeDraft(screen(["● Done", RULE, "❯ fix the", "  tests", RULE, "  ? help"]))).toBe(
      "fix the\n  tests",
    );
    expect(claudeDraft(screen(["● Done", RULE, "❯ "]))).toBeNull();
    expect(claudeDraft(screen([RULE, "❯ 1. Yes", RULE, " esc to cancel"]))).toBeNull();
    // A hint wrapped in a narrow pane, and an old box above a dialog with its own rule.
    expect(claudeDraft(screen([RULE, "❯ ", RULE, " tab to amend · esc", " to cancel"]))).toBeNull();
    expect(claudeDraft(screen([RULE, "❯ ", RULE, "", RULE, " Bash command"]))).toBeNull();
  });
});
