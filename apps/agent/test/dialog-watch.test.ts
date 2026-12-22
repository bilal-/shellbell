import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PromptScreen } from "@shellbell/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentState, BackendEvent } from "../src/backends/types.js";
import { DialogWatch } from "../src/dialog-watch.js";
import { EventEngine, type Ring } from "../src/events.js";

type AgentStateEvent = Extract<BackendEvent, { type: "agent-state" }>;

const FIXTURES = join(
  import.meta.dirname,
  "../../../packages/protocol/test/fixtures/prompt-screens",
);
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");

/** A plain-text screen, with the cursor on its last row of text. */
function textScreen(text: string): PromptScreen {
  const rows = text.replace(/\n$/, "").split("\n");
  let last = rows.length - 1;
  while (last > 0 && !rows[last]!.trim()) last--;
  return {
    cursor: { x: 0, y: last },
    lines: rows.map((t) => ({ r: t ? [{ t }] : [] })) as PromptScreen["lines"],
  };
}

const MULTI = fixture("claude-2.1.353-ask-multi.txt");
const MULTI_FREE_TEXT = fixture("claude-2.1.353-ask-multi-freetext-highlighted.txt");
const PLAN = fixture("claude-2.1.353-plan.txt");
/** Another question, as asked in a later turn. */
const MULTI_B = MULTI.replace(
  "Which of these fruits do you like: apple, banana, cherry?",
  "Which of these vegetables do you like: carrot, leek, pea?",
);
const COMPOSER = [
  "",
  "✻ Cogitated for 2s · done 10:23 AM",
  "",
  "─".repeat(100),
  "❯ ",
  "─".repeat(100),
  "  ⏵⏵ auto mode on (shift+tab to cycle)",
].join("\n");

const SESSION = "herdr:term_a";

function harness(initial: string | null, o: { hookBusy?: () => boolean | null } = {}) {
  let text = initial;
  let reads = 0;
  const engine = new EventEngine({
    notifyMinCommandMs: 10_000,
    idleQuietMs: 4000,
    idleMinActiveMs: 1500,
  });
  const rings: Ring[] = [];
  engine.on("ring", (r) => rings.push(r));
  const delivered: AgentState[] = [];
  const watch = new DialogWatch({
    read: async () => {
      reads++;
      return text === null ? null : textScreen(text);
    },
    deliver: (e) => {
      delivered.push(e.state);
      engine.onBackendEvent(e);
    },
    watchMs: 10_000,
    gapMs: 500,
    ...(o.hookBusy && { hookBusy: o.hookBusy }),
  });
  const state = (s: AgentState, agent?: string) => {
    const e: AgentStateEvent = {
      type: "agent-state",
      sessionId: SESSION,
      state: s,
      ...(agent !== undefined && { agent }),
      at: Date.now(),
    };
    watch.onAgentState(e);
  };
  return {
    engine,
    rings,
    delivered,
    watch,
    state,
    redraw: () => watch.onScreenChanged(SESSION),
    show: (next: string | null) => {
      text = next;
    },
    reads: () => reads,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("an agent waiting on a dialog its terminal reports as done", () => {
  it("shows a multi-select question as waiting and rings once, not as a finished turn", async () => {
    const h = harness(MULTI);
    h.state("working");
    await vi.advanceTimersByTimeAsync(20_000);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    expect(h.watch.waiting(SESSION)).toBe(true);
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-blocked"]);

    // Redraws of the same dialog, a moved highlight, the free-text row: no second ring.
    for (const screen of [MULTI, MULTI_FREE_TEXT, MULTI]) {
      h.show(screen);
      h.redraw();
      await vi.advanceTimersByTimeAsync(600);
    }
    expect(h.rings).toHaveLength(1);
    expect(h.delivered).toEqual(["working", "blocked"]);

    // The owner dismisses it in the terminal: back to the terminal's own state, silently.
    h.show(COMPOSER);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    expect(h.watch.waiting(SESSION)).toBe(false);
    expect(h.rings).toHaveLength(1);
  });

  it("finds a dialog drawn just after the agent stopped", async () => {
    const h = harness(COMPOSER);
    h.state("working");
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    h.show(MULTI);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
  });

  it("drops a read overtaken by the agent working again", async () => {
    const h = harness(MULTI);
    h.state("working");
    h.state("done");
    h.state("working");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    expect(h.rings).toEqual([]);
    expect(h.delivered).toEqual(["working", "working"]);
  });

  it("keeps the terminal's state when the screen can't be read", async () => {
    const h = harness(null);
    h.state("working");
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toEqual(["working", "done"]);
  });

  it("does not ring for a dialog already up when the computer first sees the session", async () => {
    const h = harness(MULTI);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    expect(h.rings).toEqual([]);
  });

  it("reads nothing while an agent works, and nothing once a quiet idle pane is old", async () => {
    const h = harness(COMPOSER);
    h.state("working");
    for (let i = 0; i < 20; i++) {
      h.redraw();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(h.reads()).toBe(0);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reads()).toBe(1);
    // Many redraws within one gap are one read.
    for (let i = 0; i < 10; i++) h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.reads()).toBe(2);
    await vi.advanceTimersByTimeAsync(20_000);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.reads()).toBe(2);
  });
});

describe("a dialog shown while the agent's hooks say it works", () => {
  it("must not fire: a failed read keeps the dialog waiting, not working", async () => {
    // Antigravity mid-turn (its hook says busy) asks a question its terminal reports as done.
    const h = harness(MULTI, { hookBusy: () => true });
    h.state("working");
    await vi.advanceTimersByTimeAsync(20_000);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    h.delivered.length = 0;
    // A redraw whose read fails, then the same dialog read again.
    h.show(null);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    h.show(MULTI);
    h.redraw();
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    expect(h.delivered).not.toContain("working");
  });
});

describe("a dialog answered at the computer while the agent's hooks say it works again", () => {
  it("reads the screen again after a failed read, with no redraw to prompt it", async () => {
    let busy = false;
    const h = harness(MULTI, { hookBusy: () => busy });
    h.state("working");
    await vi.advanceTimersByTimeAsync(20_000);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    // Answered: the hook says it works again, and the one read that follows fails.
    busy = true;
    h.show(null);
    h.watch.onHookChanged(SESSION);
    await vi.advanceTimersByTimeAsync(600);
    // The screen can be read again, but nothing redraws to say so.
    h.show(COMPOSER);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.engine.stateOf(SESSION)).toBe("running");
  });
});

describe("a dialog answered at the computer, then a failed read", () => {
  it("reads again when the hooks already say the turn finished", async () => {
    let busy: boolean | null = true;
    const h = harness(MULTI, { hookBusy: () => busy });
    h.state("working");
    await vi.advanceTimersByTimeAsync(20_000);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    // Answered, and the agent finished before the read the hooks' change prompted; it fails.
    busy = false;
    h.show(null);
    h.watch.onHookChanged(SESSION);
    await vi.advanceTimersByTimeAsync(600);
    // The idle composer can be read again, but nothing redraws to say so.
    h.show(COMPOSER);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
  });

  it("reads again after the terminal's own stop, whose read failed", async () => {
    const h = harness(MULTI, { hookBusy: () => true });
    h.state("working");
    await vi.advanceTimersByTimeAsync(20_000);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    // Answered; the main loop stops to wait on a subagent and the read with that stop fails.
    h.show(null);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    h.show(COMPOSER);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.engine.stateOf(SESSION)).toBe("running");
  });

  it("must not fire: reads that keep failing after the hooks said finished stop a while later", async () => {
    let busy: boolean | null = true;
    const h = harness(MULTI, { hookBusy: () => busy });
    h.state("working");
    await vi.advanceTimersByTimeAsync(20_000);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    busy = false;
    h.show(null);
    h.watch.onHookChanged(SESSION);
    await vi.advanceTimersByTimeAsync(30_000);
    const reads = h.reads();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.reads()).toBe(reads);
  });

  it("must not fire: with no hooks a failed read keeps the dialog and reads no more", async () => {
    const h = harness(MULTI);
    h.state("working");
    await vi.advanceTimersByTimeAsync(20_000);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    h.show(null);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    const reads = h.reads();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.reads()).toBe(reads);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
  });
});

describe("a turn ended quietly", () => {
  it("must not fire: the hooks then saying finished, for another conversation, keep it quiet", async () => {
    let busy: boolean | null = true;
    const h = harness(COMPOSER, { hookBusy: () => busy });
    h.state("done", "agy");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    // Esc: the start of work lapses and the hook ends the turn quietly; the screen's first read
    // shows it idle, and the second is a gap later.
    busy = null;
    h.watch.onAgentState({
      type: "agent-state",
      sessionId: SESSION,
      state: "done",
      agent: "agy",
      quiet: true,
      at: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(0);
    // The pane is proved to run an earlier conversation, whose last turn ended fully idle.
    busy = false;
    h.watch.onHookChanged(SESSION);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    expect(h.rings).toEqual([]);
  });

  it("must not fire: a tray left frozen on screen after the quiet stop keeps it quiet", async () => {
    const RULE = "─".repeat(40);
    const tray = ["⣻  Running command... 5s", RULE, "> ", RULE].join("\n");
    const h = harness(tray, { hookBusy: () => null });
    h.state("working", "agy");
    await vi.advanceTimersByTimeAsync(20_000);
    h.state("done", "agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    // Esc: the hook ends the turn quietly; the tray stays drawn, unchanged, then goes.
    h.watch.onAgentState({
      type: "agent-state",
      sessionId: SESSION,
      state: "done",
      agent: "agy",
      quiet: true,
      at: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(0);
    h.show([RULE, "> ", RULE].join("\n"));
    h.redraw();
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    expect(h.rings).toEqual([]);
  });
});

describe("screens that must not show an agent as waiting", () => {
  const cases: [string, string][] = [
    ["a numbered checklist in a reply", fixture("claude-2.1.353-reply-checklist.txt")],
    ["the owner's own numbered message", fixture("claude-2.1.353-user-numbered-list.txt")],
    // The question was answered; it stays in scrollback above the composer.
    [
      "a finished dialog in scrollback",
      `${MULTI.replace(/\n$/, "")}\n\n⏺ User answered: Apple, Banana\n${COMPOSER}`,
    ],
    ["an idle composer", COMPOSER],
  ];
  for (const [name, screen] of cases)
    it(name, async () => {
      const h = harness(screen);
      h.state("working");
      await vi.advanceTimersByTimeAsync(20_000);
      h.state("done");
      await vi.advanceTimersByTimeAsync(0);
      h.redraw();
      await vi.advanceTimersByTimeAsync(600);
      expect(h.engine.stateOf(SESSION)).toBe("finished");
      expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    });
});

describe("a question asked in a turn the terminal reports as done throughout", () => {
  // The S22 device run: Claude Code 2.1.353 on Herdr 0.9.5. Herdr never reported the second turn
  // as working, and its question appeared long after the 10 s window.
  it("rings question A, then question B after Esc and a new prompt, once each", async () => {
    expect(MULTI_B).not.toBe(MULTI);
    const h = harness(MULTI);
    h.state("working");
    await vi.advanceTimersByTimeAsync(20_000);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-blocked"]);

    // Esc: the dialog goes and Claude Code writes the declined answer. Herdr: still done.
    h.show(COMPOSER);
    h.redraw();
    h.watch.onTranscriptActivity(SESSION);
    h.watch.onTranscriptQuestion(SESSION, null);
    h.state("done");
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("finished");

    // About 6 s later a new prompt; Claude works for a while with Herdr still saying done.
    await vi.advanceTimersByTimeAsync(6_000);
    h.watch.onTranscriptActivity(SESSION);
    await vi.advanceTimersByTimeAsync(15_000);
    const before = h.reads();
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    // Past the window: screen changes alone are not read.
    expect(h.reads()).toBe(before);

    // Its AskUserQuestion call lands in the transcript, then the dialog is drawn.
    h.watch.onTranscriptActivity(SESSION);
    h.watch.onTranscriptQuestion(SESSION, "toolu_B");
    await vi.advanceTimersByTimeAsync(600);
    expect(h.rings).toHaveLength(1);
    h.show(MULTI_B);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    expect(h.watch.waiting(SESSION)).toBe(true);
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-blocked", "agent-blocked"]);

    // Its redraws ring nothing more.
    for (const screen of [MULTI_B, MULTI_B.replace("❯ 1.", "  1.")]) {
      h.show(screen);
      h.redraw();
      await vi.advanceTimersByTimeAsync(600);
    }
    expect(h.rings).toHaveLength(2);
  });

  it("rings a dialog in a new turn after a question the terminal reported blocked itself", async () => {
    const h = harness(COMPOSER);
    h.state("working");
    h.state("blocked");
    h.state("done");
    await vi.advanceTimersByTimeAsync(600);
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
    // The same dialog still up after a blocked -> done flap is not another question.
    h.show(MULTI);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.rings).toHaveLength(1);
    h.show(COMPOSER);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    h.watch.onTranscriptActivity(SESSION);
    h.watch.onTranscriptQuestion(SESSION, "toolu_1");
    h.show(MULTI_B);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.rings).toHaveLength(2);
  });

  it("finds a question drawn before its transcript call was read", async () => {
    const h = harness(COMPOSER);
    h.state("working");
    h.state("done");
    await vi.advanceTimersByTimeAsync(30_000);
    h.show(MULTI);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    h.watch.onTranscriptQuestion(SESSION, "toolu_1");
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
  });

  it("does not ring the same question again after a glitch or a tab change without a new turn", async () => {
    const h = harness(MULTI);
    h.state("working");
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    h.watch.onTranscriptQuestion(SESSION, "toolu_1");
    for (const screen of [COMPOSER, MULTI, COMPOSER, MULTI_B]) {
      h.show(screen);
      h.redraw();
      await vi.advanceTimersByTimeAsync(600);
    }
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
  });

  it("rings question B drawn straight over question A, once it is a new call", async () => {
    const h = harness(MULTI);
    h.state("working");
    h.state("done");
    h.watch.onTranscriptQuestion(SESSION, "toolu_A");
    await vi.advanceTimersByTimeAsync(600);
    expect(h.rings).toHaveLength(1);
    h.watch.onTranscriptActivity(SESSION);
    h.watch.onTranscriptQuestion(SESSION, "toolu_B");
    h.show(MULTI_B);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    expect(h.rings).toHaveLength(2);
  });

  it("rings question B drawn straight over question A before B's call is read", async () => {
    const h = harness(MULTI);
    h.state("working");
    h.state("done");
    h.watch.onTranscriptQuestion(SESSION, "toolu_A");
    await vi.advanceTimersByTimeAsync(600);
    expect(h.rings).toHaveLength(1);
    // The screen is read before the transcript: A's call still reads as open.
    h.show(MULTI_B);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.rings).toHaveLength(1);
    h.watch.onTranscriptActivity(SESSION);
    h.watch.onTranscriptQuestion(SESSION, "toolu_B");
    await vi.advanceTimersByTimeAsync(600);
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-blocked", "agent-blocked"]);
    // Its redraws ring nothing more.
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.rings).toHaveLength(2);
  });

  it("rings question B drawn over question A once A's call is answered, before B's is read", async () => {
    const h = harness(MULTI);
    h.state("working");
    h.state("done");
    h.watch.onTranscriptQuestion(SESSION, "toolu_A");
    await vi.advanceTimersByTimeAsync(600);
    h.watch.onTranscriptActivity(SESSION);
    h.watch.onTranscriptQuestion(SESSION, null);
    h.show(MULTI_B);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.rings).toHaveLength(2);
    h.watch.onTranscriptQuestion(SESSION, "toolu_B");
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.rings).toHaveLength(2);
  });

  for (const callFirst of [true, false])
    it(`rings a second plan with the same dialog in a new call (${callFirst ? "call" : "screen"} read first)`, async () => {
      const h = harness(PLAN);
      h.state("working");
      h.state("done");
      h.watch.onTranscriptQuestion(SESSION, "toolu_1");
      await vi.advanceTimersByTimeAsync(600);
      expect(h.rings).toHaveLength(1);
      // Feedback on the plan: the dialog goes and its call is answered; Herdr still says done.
      h.show(COMPOSER);
      h.redraw();
      h.watch.onTranscriptActivity(SESSION);
      h.watch.onTranscriptQuestion(SESSION, null);
      await vi.advanceTimersByTimeAsync(600);
      expect(h.engine.stateOf(SESSION)).toBe("finished");
      h.watch.onTranscriptActivity(SESSION);
      if (callFirst) h.watch.onTranscriptQuestion(SESSION, "toolu_2");
      h.show(PLAN);
      h.redraw();
      await vi.advanceTimersByTimeAsync(600);
      if (!callFirst) h.watch.onTranscriptQuestion(SESSION, "toolu_2");
      await vi.advanceTimersByTimeAsync(600);
      expect(h.engine.stateOf(SESSION)).toBe("blocked");
      expect(h.rings.map((r) => r.reason)).toEqual(["agent-blocked", "agent-blocked"]);
    });

  it("does not ring a plan again when its call is answered while it is still drawn", async () => {
    const h = harness(PLAN);
    h.state("working");
    h.state("done");
    h.watch.onTranscriptQuestion(SESSION, "toolu_1");
    await vi.advanceTimersByTimeAsync(600);
    // The answer is written a moment before the dialog goes.
    h.watch.onTranscriptActivity(SESSION);
    h.watch.onTranscriptQuestion(SESSION, null);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    h.show(COMPOSER);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.rings).toHaveLength(1);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
  });

  it("does not ring the same plan again for transcript growth alone", async () => {
    const h = harness(PLAN);
    h.state("working");
    h.state("done");
    h.watch.onTranscriptQuestion(SESSION, "toolu_1");
    await vi.advanceTimersByTimeAsync(600);
    for (const screen of [COMPOSER, PLAN]) {
      h.show(screen);
      h.redraw();
      h.watch.onTranscriptActivity(SESSION);
      await vi.advanceTimersByTimeAsync(600);
    }
    expect(h.rings).toHaveLength(1);
  });

  it("keeps one call's tabs one question, even with transcript growth while a tab reads as none", async () => {
    const h = harness(MULTI);
    h.state("working");
    h.state("done");
    h.watch.onTranscriptQuestion(SESSION, "toolu_1");
    await vi.advanceTimersByTimeAsync(600);
    h.show(COMPOSER);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    // A background task writes to the transcript meanwhile.
    h.watch.onTranscriptActivity(SESSION);
    await vi.advanceTimersByTimeAsync(600);
    h.show(MULTI_B);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
    expect(h.rings).toHaveLength(1);
  });

  it("reads once on transcript growth, for a dialog drawn while nothing was read", async () => {
    const h = harness(COMPOSER);
    h.state("working");
    h.state("done");
    await vi.advanceTimersByTimeAsync(30_000);
    h.show(MULTI);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    h.watch.onTranscriptActivity(SESSION);
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("blocked");
  });

  it("stops reading for a question call left open, after the arming limit", async () => {
    const h = harness(COMPOSER);
    h.state("working");
    h.state("done");
    await vi.advanceTimersByTimeAsync(30_000);
    h.watch.onTranscriptQuestion(SESSION, "toolu_1");
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    const reads = h.reads();
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.reads()).toBe(reads);
  });

  it("rings a new question again after the agent works, as before", async () => {
    const h = harness(MULTI);
    h.state("working");
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    h.state("working");
    h.show(MULTI_B);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-blocked", "agent-blocked"]);
  });

  it("reads only on screen changes while a question is open, and stops once it is answered", async () => {
    const h = harness(COMPOSER);
    h.state("working");
    h.state("done");
    await vi.advanceTimersByTimeAsync(30_000);
    const start = h.reads();
    h.watch.onTranscriptQuestion(SESSION, "toolu_1");
    await vi.advanceTimersByTimeAsync(600);
    expect(h.reads()).toBe(start + 1);
    // A quiet screen is not read at all, however long the question stays open.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.reads()).toBe(start + 1);
    // A burst of redraws is at most one read per half second.
    for (let i = 0; i < 20; i++) {
      h.redraw();
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(h.reads() - start - 1).toBeLessThanOrEqual(3);
    const answered = h.reads();
    h.watch.onTranscriptQuestion(SESSION, null);
    await vi.advanceTimersByTimeAsync(600);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.reads()).toBe(answered);
    expect(h.rings).toEqual([]);
  });

  it("does not arm while the agent works or is reported blocked", async () => {
    const h = harness(MULTI);
    h.state("working");
    h.watch.onTranscriptQuestion(SESSION, "toolu_1");
    h.watch.onTranscriptActivity(SESSION);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.reads()).toBe(0);
  });
});

describe("an open question in the transcript with no dialog on screen", () => {
  const cases: [string, string | null][] = [
    ["the composer, as when the owner types an answer instead", COMPOSER],
    ["a numbered checklist in a reply", fixture("claude-2.1.353-reply-checklist.txt")],
    ["the owner's own numbered message", fixture("claude-2.1.353-user-numbered-list.txt")],
    ["an unreadable screen", null],
  ];
  for (const [name, screen] of cases)
    it(name, async () => {
      const h = harness(screen);
      h.state("working");
      h.state("done");
      await vi.advanceTimersByTimeAsync(30_000);
      h.watch.onTranscriptActivity(SESSION);
      h.watch.onTranscriptQuestion(SESSION, "toolu_1");
      for (let i = 0; i < 5; i++) {
        h.redraw();
        await vi.advanceTimersByTimeAsync(600);
      }
      expect(h.reads()).toBeGreaterThan(1);
      expect(h.engine.stateOf(SESSION)).toBe("finished");
      expect(h.watch.waiting(SESSION)).toBe(false);
      expect(h.rings).toEqual([]);
    });
});

/** Synthetic Antigravity screens: its conversation, spinner, input box, tray and footer. */
const AGY_RULE = "─".repeat(100);
const AGY_FOOTER = "◐ Gemini 3 Pro · fast │ ━━── 12% 120k/1M │ demo ⎇ main";
function agyScreen(parts: { spinner?: string; tray?: readonly string[] }): string {
  return [
    "● Ran (pnpm test)",
    "  └ 12 passed",
    "",
    ...(parts.spinner ? [parts.spinner, "└ 2 subagents"] : []),
    AGY_RULE,
    "> ",
    AGY_RULE,
    ...(parts.tray?.length ? [...parts.tray, AGY_RULE] : []),
    AGY_FOOTER,
  ].join("\n");
}
const SUBAGENT_A = "● Agent(reviewer: Check the parser) · Gemini Neon  Running command · 1m4s";
const SUBAGENT_B = "● Agent(writer: Draft the notes) · Gemini Neon  Thinking · 12s";
const AGY_DELEGATING = agyScreen({ tray: [SUBAGENT_A, SUBAGENT_B] });
const AGY_IDLE = agyScreen({});

describe("Antigravity reported idle while its own screen shows work going on", () => {
  it("stays working through Herdr's idle flips while subagents run, then finishes once", async () => {
    const h = harness(AGY_DELEGATING);
    h.state("working", "agy");
    await vi.advanceTimersByTimeAsync(20_000);
    // Herdr's flips, as measured: idle for seconds between turns of the main loop.
    for (let flip = 0; flip < 3; flip++) {
      h.state("idle");
      await vi.advanceTimersByTimeAsync(0);
      expect(h.engine.stateOf(SESSION)).toBe("running");
      for (let i = 0; i < 8; i++) {
        h.redraw();
        await vi.advanceTimersByTimeAsync(500);
        expect(h.engine.stateOf(SESSION)).toBe("running");
      }
      h.state("working");
      await vi.advanceTimersByTimeAsync(25_000);
    }
    expect(h.rings).toEqual([]);
    expect(h.delivered.every((state) => state === "working")).toBe(true);

    // The last subagent ends and the main loop with it: idle, rung once as a finished turn.
    h.state("idle");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    h.show(AGY_IDLE);
    h.redraw();
    // One read finds it idle, a second a gap later confirms it.
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["quiet"]);
    expect(h.rings[0]?.durationMs).toBeGreaterThan(90_000);
  });

  it("keeps reading for as long as the work lasts, past the usual watch", async () => {
    const h = harness(AGY_DELEGATING);
    h.state("working", "agy");
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 120; i++) {
      h.redraw();
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(h.engine.stateOf(SESSION)).toBe("running");
    h.show(AGY_IDLE);
    h.redraw();
    // One read finds it idle, a second a gap later confirms it.
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    expect(h.delivered).toEqual(["working", "working", "done"]);
  });

  it("counts the spinner above the box alone as work", async () => {
    const h = harness(agyScreen({ spinner: "⣟  Running command... 5s" }));
    h.state("working", "agy");
    h.state("idle");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("running");
  });

  it("learns the agent from a later report too", async () => {
    const h = harness(AGY_DELEGATING);
    h.state("working");
    h.state("idle", "agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("running");
  });
});

describe("Antigravity's work evidence when its screen goes quiet or half drawn", () => {
  /** Herdr reports idle while subagents run: the session shows as working. */
  async function delegating() {
    const h = harness(AGY_DELEGATING);
    h.state("working", "agy");
    await vi.advanceTimersByTimeAsync(20_000);
    h.state("idle");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    return h;
  }

  it("finishes once the tray clears, though the read after the last redraw failed", async () => {
    const h = await delegating();
    h.show(null);
    h.redraw();
    await vi.advanceTimersByTimeAsync(600);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    // The pane is quiet now: no redraw comes, but the screen reads again.
    h.show(AGY_IDLE);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["quiet"]);
  });

  it("stops trusting a tray that hasn't changed for minutes", async () => {
    const h = await delegating();
    // Frozen: the same tray, no redraws, Herdr still idle.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["quiet"]);
  });

  it("must not fire: a sleep longer than the tray's limit doesn't end the work on wake", async () => {
    const h = await delegating();
    await vi.advanceTimersByTimeAsync(60_000);
    // The lid closes: no timer runs for nine minutes, then the poll is long overdue.
    vi.setSystemTime(Date.now() + 9 * 60_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    expect(h.rings).toEqual([]);
    // Awake again, the tray clears when the work really ends: that rings.
    h.show(AGY_IDLE);
    h.redraw();
    await vi.advanceTimersByTimeAsync(1_200);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["quiet"]);
  });

  it("must fire: a tray frozen for minutes after a wake still stops counting", async () => {
    const h = await delegating();
    vi.setSystemTime(Date.now() + 9 * 60_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["quiet"]);
  });

  it("must not finish work whose tray keeps changing, however long it runs", async () => {
    const h = await delegating();
    for (let s = 0; s < 600; s += 5) {
      h.show(agyScreen({ tray: [SUBAGENT_A.replace("1m4s", `${s}s`)] }));
      h.redraw();
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(h.engine.stateOf(SESSION)).toBe("running");
    expect(h.rings).toEqual([]);
  });

  it("rings finished once for a turn with a half-drawn frame in it", async () => {
    const h = await delegating();
    // A redraw caught midway: the conversation, but not yet its input box or tray.
    h.show(["● Ran (pnpm test)", "  └ 12 passed", ""].join("\n"));
    h.redraw();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    h.show(AGY_DELEGATING);
    h.redraw();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    h.show(AGY_IDLE);
    h.redraw();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["quiet"]);
  });

  it("waits for the idle screen to hold through a second stop report too", async () => {
    const h = await delegating();
    // Herdr goes from idle to done while the tray blinks out for a frame, then is back.
    h.show(AGY_IDLE);
    h.state("done");
    await vi.advanceTimersByTimeAsync(0);
    h.show(AGY_DELEGATING);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    h.show(AGY_IDLE);
    h.redraw();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    // Herdr said done, so it rings as the agent finishing, once.
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
  });

  it("stops trusting work it last saw minutes ago, through frames that can't say", async () => {
    const h = await delegating();
    h.show(["● Ran (pnpm test)", "  └ 12 passed", ""].join("\n"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    // Then no read works at all.
    h.show(null);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(h.engine.stateOf(SESSION)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["quiet"]);
    // And it stops reading.
    const reads = h.reads();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.reads()).toBe(reads);
  });

  it("waits for the idle screen to hold before finishing", async () => {
    const h = await delegating();
    // The tray blinks out for one frame, then is back.
    h.show(AGY_IDLE);
    h.redraw();
    await vi.advanceTimersByTimeAsync(500);
    h.show(AGY_DELEGATING);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.engine.stateOf(SESSION)).toBe("running");
    expect(h.rings).toEqual([]);
  });
});

describe("Antigravity screens that must not keep a session working", () => {
  const cases: [string, string | null, string | undefined][] = [
    ["an idle Antigravity", AGY_IDLE, "agy"],
    [
      "only a schedule in the tray",
      agyScreen({ tray: ["● [12:23:26] cron (every 20 minutes) running"] }),
      "agy",
    ],
    [
      "only a background shell in the tray",
      agyScreen({ tray: ["● [12:23:26] pnpm dev running"] }),
      "agy",
    ],
    ["a subagent's row in the conversation above the box", `${SUBAGENT_A}\n${AGY_IDLE}`, "agy"],
    [
      "a spinner-like line in the conversation, not over the box",
      `⣟  Loading data... 5s\n\nIt printed that while it ran.\n${AGY_IDLE}`,
      "agy",
    ],
    ["the same tray under another agent", AGY_DELEGATING, "claude"],
    ["the same tray with no agent known", AGY_DELEGATING, undefined],
    ["an unreadable screen", null, "agy"],
  ];
  for (const [name, screen, agent] of cases)
    it(name, async () => {
      const h = harness(screen);
      h.state("working", agent);
      await vi.advanceTimersByTimeAsync(20_000);
      h.state("idle");
      await vi.advanceTimersByTimeAsync(0);
      expect(h.engine.stateOf(SESSION)).toBe("finished");
      expect(h.rings.map((r) => r.reason)).toEqual(["quiet"]);
      // A quiet idle pane is still read no more once its watch is over.
      await vi.advanceTimersByTimeAsync(20_000);
      const reads = h.reads();
      h.redraw();
      await vi.advanceTimersByTimeAsync(600);
      expect(h.reads()).toBe(reads);
    });
});
