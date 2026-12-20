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

function harness(initial: string | null) {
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
  });
  const state = (s: AgentState) => {
    const e: AgentStateEvent = {
      type: "agent-state",
      sessionId: SESSION,
      state: s,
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
