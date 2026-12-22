import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PromptScreen } from "@shellbell/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackendEvent } from "../src/backends/types.js";
import { DialogWatch } from "../src/dialog-watch.js";
import { EventEngine, type Ring } from "../src/events.js";
import { ScreenAgentStates, type ScreenStateTrace } from "../src/screen-agent-states.js";

type AgentStateEvent = Extract<BackendEvent, { type: "agent-state" }>;

const SCREENS = join(import.meta.dirname, "fixtures/agent-screens");
const PROMPTS = join(
  import.meta.dirname,
  "../../../packages/protocol/test/fixtures/prompt-screens",
);
const rows = (dir: string, name: string) =>
  readFileSync(join(dir, name), "utf8").replace(/\n$/, "").split("\n");

/** A plain-text screen, with the cursor on its last row of text. */
function textScreen(lines: readonly string[]): PromptScreen {
  let last = lines.length - 1;
  while (last > 0 && !lines[last]!.trim()) last--;
  return {
    cursor: { x: 0, y: last },
    lines: lines.map((t) => ({ r: t ? [{ t }] : [] })) as PromptScreen["lines"],
  };
}

const CODEX_IDLE = rows(SCREENS, "codex-0.173-idle.txt");
const CODEX_PROMPT = CODEX_IDLE.findIndex((row) => row.startsWith("› "));
const codexWith = (...extra: string[]) => [
  ...CODEX_IDLE.slice(0, CODEX_PROMPT - 1),
  ...extra,
  "",
  ...CODEX_IDLE.slice(CODEX_PROMPT),
];
const CODEX_WORKING = codexWith("• Working (3s • esc to interrupt)");
const AGY_IDLE = rows(SCREENS, "agy-1.6.1-idle.txt");
const AGY_RULE = AGY_IDLE.findIndex((row) => row.startsWith("────"));
const AGY_WORKING = [
  ...AGY_IDLE.slice(0, AGY_RULE),
  "⣟  Running command... 5s",
  ...AGY_IDLE.slice(AGY_RULE),
];
const SHELL = ["user@host ~/projects/example % "];
/** Codex asking to run a command, as it draws its approval dialog. */
const CODEX_ASKS = rows(PROMPTS, "codex-0.173-exec-curl.txt");

describe("ScreenAgentStates", () => {
  let screens: Map<string, readonly string[]>;
  let delivered: AgentStateEvent[];
  let states: ScreenAgentStates;
  let deferred: Set<string>;
  let dialogsShown: string[];
  let traces: (ScreenStateTrace & { id: string })[];
  let reads: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    screens = new Map();
    delivered = [];
    deferred = new Set();
    dialogsShown = [];
    traces = [];
    reads = [];
    states = new ScreenAgentStates({
      applies: (id) => id.startsWith("tmux:") || id.startsWith("iterm2:"),
      read: async (id) => {
        reads.push(id);
        const lines = screens.get(id);
        return lines ? textScreen(lines) : null;
      },
      deliver: (e) => delivered.push(e),
      defers: (id) => deferred.has(id),
      dialogShown: (id) => dialogsShown.push(id),
      trace: (id, trace) => traces.push({ id, ...trace }),
      now: () => Date.now(),
    });
  });
  afterEach(() => {
    states.stop();
    vi.useRealTimers();
  });

  const said = () => delivered.map((e) => `${e.sessionId} ${e.agent} ${e.state}`);

  it("reads an idle Codex and an idle Antigravity on tmux and iTerm2 as idle", async () => {
    screens.set("tmux:%1", CODEX_IDLE);
    screens.set("iterm2:a", AGY_IDLE);
    states.onSessions([
      { id: "tmux:%1", agent: { kind: "codex" } },
      { id: "iterm2:a", agent: { kind: "agy" } },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(said()).toEqual(["tmux:%1 codex idle", "iterm2:a agy idle"]);
    // A quiet idle pane is not read again, nor said again on the next list.
    states.onSessions([
      { id: "tmux:%1", agent: { kind: "codex" } },
      { id: "iterm2:a", agent: { kind: "agy" } },
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(delivered).toHaveLength(2);
  });

  it("reads an idle Codex in a narrow iTerm2 window, its footer on two rows, as idle", async () => {
    // As iTerm2 showed it at 80 columns by 25 rows: its last 25 rows.
    screens.set("iterm2:a", rows(SCREENS, "codex-0.173-idle-80col.txt").slice(-25));
    states.onSessions([{ id: "iterm2:a", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(said()).toEqual(["iterm2:a codex idle"]);
  });

  it("reads a working agent as working, and ends its turn once two reads show it stopped", async () => {
    screens.set("tmux:%1", CODEX_WORKING);
    states.onSessions([{ id: "tmux:%1", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(said()).toEqual(["tmux:%1 codex working"]);
    // Its timer ticks: still working, said once.
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(delivered).toHaveLength(1);
    screens.set("tmux:%1", CODEX_IDLE);
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    // One frame at the prompt isn't the end yet.
    expect(delivered).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1500);
    expect(said()).toEqual(["tmux:%1 codex working", "tmux:%1 codex done"]);
  });

  it("must not end a turn on one frame between two steps, or on a frame that can't say", async () => {
    screens.set("tmux:%1", AGY_WORKING);
    states.onSessions([{ id: "tmux:%1", agent: { kind: "agy" } }]);
    await vi.advanceTimersByTimeAsync(0);
    screens.set("tmux:%1", AGY_IDLE);
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    screens.set("tmux:%1", AGY_WORKING);
    await vi.advanceTimersByTimeAsync(1500);
    // Half drawn: no input box.
    screens.set("tmux:%1", AGY_IDLE.slice(0, AGY_RULE));
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(5000);
    expect(said()).toEqual(["tmux:%1 agy working"]);
  });

  it("must not say anything for a shell, Claude Code, or a terminal that reports its own", async () => {
    screens.set("tmux:%1", SHELL);
    screens.set("tmux:%2", CODEX_IDLE);
    screens.set("herdr:p1", CODEX_IDLE);
    states.onSessions([
      { id: "tmux:%1" },
      { id: "tmux:%2", agent: { kind: "claude" } },
      { id: "herdr:p1", agent: { kind: "codex" } },
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(delivered).toEqual([]);
  });

  it("must not read a shell's screen as the agent idle while the agent starts", async () => {
    // The terminal names Codex before Codex draws: the shell's screen still shows.
    screens.set("tmux:%1", SHELL);
    states.onSessions([{ id: "tmux:%1", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toEqual([]);
    screens.set("tmux:%1", CODEX_IDLE);
    await vi.advanceTimersByTimeAsync(5000);
    expect(said()).toEqual(["tmux:%1 codex idle"]);
  });

  it("says the state is unknown once the agent leaves the pane", async () => {
    screens.set("tmux:%1", CODEX_IDLE);
    states.onSessions([{ id: "tmux:%1", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    screens.set("tmux:%1", SHELL);
    states.onSessions([{ id: "tmux:%1" }]);
    expect(said()).toEqual(["tmux:%1 codex idle", "tmux:%1 codex unknown"]);
    // A session that went says nothing more.
    screens.set("tmux:%2", CODEX_IDLE);
    states.onSessions([{ id: "tmux:%2", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    states.onSessions([]);
    expect(said()).toEqual(["tmux:%1 codex idle", "tmux:%1 codex unknown", "tmux:%2 codex idle"]);
  });

  it("ends a turn at a dialog at once, for the dialog watch to read as waiting", async () => {
    const engine = new EventEngine({
      notifyMinCommandMs: 0,
      idleQuietMs: 1000,
      idleMinActiveMs: 0,
    });
    const rings: Ring[] = [];
    engine.on("ring", (r) => rings.push(r));
    const dialogs = new DialogWatch({
      read: async (id) => {
        const lines = screens.get(id);
        return lines ? textScreen(lines) : null;
      },
      deliver: (e) => engine.onBackendEvent(e),
    });
    states.stop();
    states = new ScreenAgentStates({
      applies: () => true,
      read: async (id) => {
        const lines = screens.get(id);
        return lines ? textScreen(lines) : null;
      },
      deliver: (e) => dialogs.onAgentState(e),
    });
    screens.set("tmux:%1", CODEX_WORKING);
    states.onSessions([{ id: "tmux:%1", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.stateOf("tmux:%1")).toBe("running");
    expect(engine.activityOf("tmux:%1").reportsAgentState).toBe(true);
    screens.set("tmux:%1", CODEX_ASKS);
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(engine.stateOf("tmux:%1")).toBe("blocked");
    expect(rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
    // Answered at the computer: back at its prompt.
    screens.set("tmux:%1", CODEX_IDLE);
    states.onScreenChanged("tmux:%1");
    dialogs.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(engine.stateOf("tmux:%1")).toBe("finished");
    dialogs.stop();
  });
  it("shows an agent waiting on a dialog too tall to answer from the phone, and rings", async () => {
    const engine = new EventEngine({
      notifyMinCommandMs: 0,
      idleQuietMs: 1000,
      idleMinActiveMs: 0,
    });
    const rings: Ring[] = [];
    engine.on("ring", (r) => rings.push(r));
    const dialogs = new DialogWatch({
      read: async (id) => {
        const lines = screens.get(id);
        return lines ? textScreen(lines) : null;
      },
      deliver: (e) => engine.onBackendEvent(e),
    });
    states.stop();
    states = new ScreenAgentStates({
      applies: () => true,
      read: async (id) => {
        const lines = screens.get(id);
        return lines ? textScreen(lines) : null;
      },
      deliver: (e) => dialogs.onAgentState(e),
    });
    // A command over 24 rows: its header is too far above the choices to match the dialog whole.
    const command = CODEX_ASKS.findIndex((row) => row.startsWith("  $ curl"));
    const tall = [
      ...CODEX_ASKS.slice(0, command + 1),
      ...Array.from({ length: 30 }, (_, i) => `    -H 'X-Header-${i}: value'`),
      ...CODEX_ASKS.slice(command + 1),
    ];
    screens.set("tmux:%1", CODEX_WORKING);
    states.onSessions([{ id: "tmux:%1", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    screens.set("tmux:%1", tall);
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(engine.stateOf("tmux:%1")).toBe("blocked");
    expect(rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
    // Redrawn, it is the same question: no second ring, and no poll holding it.
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rings).toHaveLength(1);
    // Turned down at the computer: back at its prompt, with no work after it.
    screens.set("tmux:%1", CODEX_IDLE);
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(engine.stateOf("tmux:%1")).toBe("finished");
    expect(rings).toHaveLength(1);
    dialogs.stop();
  });

  it("shows an agent waiting on a dialog that appears while it shows stopped, too tall to answer", async () => {
    const command = CODEX_ASKS.findIndex((row) => row.startsWith("  $ curl"));
    const tall = [
      ...CODEX_ASKS.slice(0, command + 1),
      ...Array.from({ length: 30 }, (_, i) => `    --data 'line ${i}'`),
      ...CODEX_ASKS.slice(command + 1),
    ];
    screens.set("tmux:%1", CODEX_IDLE);
    states.onSessions([{ id: "tmux:%1", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    screens.set("tmux:%1", tall);
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(said()).toEqual(["tmux:%1 codex idle", "tmux:%1 codex blocked"]);
    // Answered: work, then its end.
    screens.set("tmux:%1", CODEX_WORKING);
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(said().at(-1)).toBe("tmux:%1 codex working");
  });

  it("must not show an agent waiting on a numbered list in its conversation", async () => {
    for (const [i, name] of [
      "codex-0.173-reply-numbered-list.txt",
      "codex-0.173-user-numbered-list.txt",
      "codex-0.173-exec-curl-cancelled.txt",
    ].entries())
      screens.set(`tmux:%${i}`, rows(PROMPTS, name));
    states.onSessions([0, 1, 2].map((i) => ({ id: `tmux:%${i}`, agent: { kind: "codex" } })));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(said().filter((s) => s.endsWith("blocked"))).toEqual([]);
    screens.set("tmux:%9", CODEX_WORKING);
    states.onSessions([{ id: "tmux:%9", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(said().at(-1)).toBe("tmux:%9 codex working");
  });

  it("shows an agent waiting on a dialog whose top a short pane cuts off", async () => {
    screens.set("tmux:%1", CODEX_WORKING);
    states.onSessions([{ id: "tmux:%1", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    // Eight rows: the choices and the hint, the question above them out of view.
    screens.set("tmux:%1", CODEX_ASKS.slice(-8));
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(said()).toEqual(["tmux:%1 codex working", "tmux:%1 codex blocked"]);
  });

  describe("must not show an agent waiting on numbered text that is no dialog", () => {
    const history = rows(PROMPTS, "codex-0.173-user-numbered-list.txt");
    const input =
      history.length - 1 - [...history].reverse().findIndex((row) => row.startsWith("› "));
    /** The history screen with `draft` in Codex's input row, one row or several. */
    const drafted = (...draft: string[]) => [
      ...history.slice(0, input),
      ...draft,
      ...history.slice(input + 1),
    ];
    const cases: [string, readonly string[], number | null][] = [
      ["a numbered list in the conversation", history, null],
      ["a one-line numbered draft", drafted("› 1. Do the first step"), null],
      [
        "a numbered draft over several lines",
        drafted("› 1. Do the first step", "  2. Then the second", "  3. And the third"),
        null,
      ],
      ["the cursor far above the input row", history, 0],
      [
        "an agent's reply with a hint's words in it",
        drafted(
          "• Choose one:",
          "› 1. Keep it",
          "  2. Drop it",
          "  Press enter to confirm or esc to cancel",
          "",
          "› ",
        ),
        null,
      ],
    ];
    it.each(cases)("%s", async (_name, lines, cursor) => {
      states.stop();
      states = new ScreenAgentStates({
        applies: () => true,
        read: async () => {
          const screen = textScreen(lines);
          return cursor === null ? screen : { ...screen, cursor: { x: 0, y: cursor } };
        },
        deliver: (e) => delivered.push(e),
      });
      states.onSessions([{ id: "tmux:%1", agent: { kind: "codex" } }]);
      await vi.advanceTimersByTimeAsync(0);
      states.onScreenChanged("tmux:%1");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(said()).toEqual(["tmux:%1 codex idle"]);
    });

    it("while the agent works under such a list", async () => {
      const working = [
        ...history.slice(0, input - 1),
        "• Working (3s • esc to interrupt)",
        "",
        ...history.slice(input),
      ];
      screens.set("tmux:%1", working);
      states.onSessions([{ id: "tmux:%1", agent: { kind: "codex" } }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(said()).toEqual(["tmux:%1 codex working"]);
    });
  });

  describe("an Antigravity frame caught half drawn, quoting a menu (agy)", () => {
    /** Antigravity's reply quoting another agent's dialog, above where its input box goes. */
    const quoted = [
      ...AGY_IDLE.slice(0, AGY_RULE),
      "● Claude Code asks like this, and Shellbell reads it off the screen:",
      "",
      "  ❯ 1. Yes",
      "    2. Yes, and don't ask again",
      "    3. No",
      "",
      "  Esc to cancel · Tab to amend",
    ];
    const AGY_REPLIED = [...quoted, "", ...AGY_IDLE.slice(AGY_RULE)];
    const cases: [string, readonly string[]][] = [
      ["before its input box", [...quoted, "", "", "", ""]],
      ["with the box's top rule alone", [...quoted, "", AGY_IDLE[AGY_RULE]!, "", ""]],
      [
        "with its own notice under the reply",
        [...quoted, "", " ┃ Auto is now the default agent mode", " ┃ esc to dismiss"],
      ],
    ];
    it.each(cases)("must not fire: %s", async (_name, half) => {
      screens.set("tmux:%1", AGY_WORKING);
      states.onSessions([{ id: "tmux:%1", agent: { kind: "agy" } }]);
      await vi.advanceTimersByTimeAsync(0);
      // The frame is read half drawn; the rest of it lands within moments.
      screens.set("tmux:%1", half);
      states.onScreenChanged("tmux:%1");
      await vi.advanceTimersByTimeAsync(1000);
      screens.set("tmux:%1", AGY_REPLIED);
      states.onScreenChanged("tmux:%1");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(said()).toEqual(["tmux:%1 agy working", "tmux:%1 agy done"]);
    });

    it("a menu that stays is still one, once reads have shown it for a moment", async () => {
      const menu = [
        ...AGY_IDLE.slice(0, AGY_RULE),
        "",
        "❯ 1. Allow once",
        "  2. Deny",
        "",
        "Esc to cancel",
      ];
      screens.set("tmux:%1", AGY_WORKING);
      states.onSessions([{ id: "tmux:%1", agent: { kind: "agy" } }]);
      await vi.advanceTimersByTimeAsync(0);
      screens.set("tmux:%1", menu);
      states.onScreenChanged("tmux:%1");
      await vi.advanceTimersByTimeAsync(1000);
      expect(said()).toEqual(["tmux:%1 agy working"]);
      // Held with no redraw: read again once it has shown for the confirmation time.
      await vi.advanceTimersByTimeAsync(1500);
      expect(said()).toEqual(["tmux:%1 agy working", "tmux:%1 agy blocked"]);
    });
  });

  it("reads a working agent again with no redraw, so a lost last frame can't hold it working", async () => {
    screens.set("tmux:%1", CODEX_WORKING);
    states.onSessions([{ id: "tmux:%1", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    // The turn ends, but the read of its last frame fails and nothing redraws after it.
    screens.delete("tmux:%1");
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    screens.set("tmux:%1", CODEX_IDLE);
    await vi.advanceTimersByTimeAsync(5000 + 1500 + 5000);
    expect(said()).toEqual(["tmux:%1 codex working", "tmux:%1 codex done"]);
  });

  it("must not end a turn sooner than the confirmation time, however often the screen redraws", async () => {
    screens.set("tmux:%1", CODEX_WORKING);
    states.onSessions([{ id: "tmux:%1", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    screens.set("tmux:%1", CODEX_IDLE);
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    // Redraws keep coming, a second apart: the second idle read is only 1 s after the first.
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(delivered).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(said()).toEqual(["tmux:%1 codex working", "tmux:%1 codex done"]);
  });

  it("has the dialog watch read a dialog that appears while the agent shows stopped", async () => {
    screens.set("tmux:%1", CODEX_IDLE);
    states.onSessions([{ id: "tmux:%1", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    screens.set("tmux:%1", CODEX_ASKS);
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    // The same dialog redrawn is no new one.
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(dialogsShown).toEqual(["tmux:%1"]);
    expect(said()).toEqual(["tmux:%1 codex idle"]);
  });

  it("says nothing while another source speaks for the agent, and starts afresh after", async () => {
    // Before Antigravity's hooks speak, as before its first turn, the screen says it is idle.
    screens.set("tmux:%1", AGY_IDLE);
    states.onSessions([{ id: "tmux:%1", agent: { kind: "agy" } }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(states.speaks("tmux:%1")).toBe(true);
    // The hooks speak: the screen says nothing, nor polls, through work and its end.
    deferred.add("tmux:%1");
    screens.set("tmux:%1", AGY_WORKING);
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(states.speaks("tmux:%1")).toBe(false);
    screens.set("tmux:%1", AGY_IDLE);
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(60_000);
    // What it said is withdrawn once, so nothing keeps it after Antigravity leaves the pane.
    expect(said()).toEqual(["tmux:%1 agy idle", "tmux:%1 agy unknown"]);
    // A dialog meanwhile is still the dialog watch's to read.
    screens.set("tmux:%1", CODEX_ASKS);
    states.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(dialogsShown).toEqual(["tmux:%1"]);
    // They fall silent on a quiet pane: the screen says what it shows, even what it said before.
    screens.set("tmux:%1", AGY_IDLE);
    deferred.clear();
    states.wake("tmux:%1");
    await vi.advanceTimersByTimeAsync(0);
    expect(said()).toEqual(["tmux:%1 agy idle", "tmux:%1 agy unknown", "tmux:%1 agy idle"]);
  });

  describe("a read that fails", () => {
    it("is tried again after a redraw, even once the first tries are spent", async () => {
      // iTerm2 doesn't answer in time while Codex sits idle: the first tries all fail.
      states.onSessions([{ id: "iterm2:a", agent: { kind: "codex" } }]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(delivered).toEqual([]);
      // The owner types at it; that read fails too, and nothing redraws after it.
      states.onScreenChanged("iterm2:a");
      await vi.advanceTimersByTimeAsync(1000);
      expect(delivered).toEqual([]);
      screens.set("iterm2:a", CODEX_IDLE);
      await vi.advanceTimersByTimeAsync(5000);
      expect(said()).toEqual(["iterm2:a codex idle"]);
    });

    it("must not keep reading a screen that can't say: a few tries after each redraw, no more", async () => {
      // Codex's transcript viewer, say: no input row, so its screen can't tell its state.
      screens.set("iterm2:a", SHELL);
      states.onSessions([{ id: "iterm2:a", agent: { kind: "codex" } }]);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const first = reads.length;
      expect(first).toBe(7);
      states.onScreenChanged("iterm2:a");
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(reads.length - first).toBe(7);
      expect(delivered).toEqual([]);
    });

    it("must not read again for a redraw once the screen said the state", async () => {
      screens.set("iterm2:a", CODEX_IDLE);
      states.onSessions([{ id: "iterm2:a", agent: { kind: "codex" } }]);
      await vi.advanceTimersByTimeAsync(0);
      states.onScreenChanged("iterm2:a");
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(reads).toHaveLength(2);
      expect(said()).toEqual(["iterm2:a codex idle"]);
    });
  });

  it("traces each read's outcome and why, with no screen text, for the debug log", async () => {
    states.onSessions([{ id: "iterm2:a", agent: { kind: "codex" } }]);
    await vi.advanceTimersByTimeAsync(0);
    screens.set("iterm2:a", SHELL);
    states.onScreenChanged("iterm2:a");
    await vi.advanceTimersByTimeAsync(1000);
    screens.set("iterm2:a", CODEX_IDLE);
    states.onScreenChanged("iterm2:a");
    await vi.advanceTimersByTimeAsync(1000);
    states.onSessions([{ id: "iterm2:a" }]);
    expect(
      traces.map((t) => [t.step, t.read, t.verdict, t.why, t.shown].filter(Boolean).join(" ")),
    ).toEqual([
      "track",
      "read failed",
      "read ok unknown no-input-row",
      "read ok idle no-status idle",
      "leave idle",
    ]);
    const idle = traces[3]!;
    expect(idle).toMatchObject({ agent: "codex", rows: CODEX_IDLE.length });
    expect(idle.cursorRow).toBeGreaterThan(idle.inputRow!);
    expect(CODEX_IDLE[idle.inputRow!]).toMatch(/^› /);
    expect(JSON.stringify(traces)).not.toMatch(/Ask Codex|user@host/);
  });
});
