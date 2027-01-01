import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PromptScreen } from "@shellbell/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEngine } from "../src/events.js";
import { ScreenQuestions } from "../src/screen-questions.js";

const PROMPTS = join(
  import.meta.dirname,
  "../../../packages/protocol/test/fixtures/prompt-screens",
);
function screenOf(name: string): PromptScreen {
  const lines = readFileSync(join(PROMPTS, `${name}.txt`), "utf8")
    .replace(/\n$/, "")
    .split("\n");
  return {
    cursor: { x: 0, y: lines.length - 1 },
    lines: lines.map((t) => ({ r: t ? [{ t }] : [] })) as PromptScreen["lines"],
  };
}
const ASKS = screenOf("claude-2.1.353-bash");
const PLAN = screenOf("claude-2.1.353-plan");
const TALKS = screenOf("claude-2.1.353-reply-checklist");
const CLAUDE = [{ id: "tmux:%1", agent: { kind: "claude" } }];

describe("ScreenQuestions", () => {
  let screen: PromptScreen | null;
  let hooks: boolean;
  let reads: number;
  let rings: string[];
  let engine: EventEngine;
  let questions: ScreenQuestions;
  beforeEach(() => {
    vi.useFakeTimers();
    screen = TALKS;
    hooks = false;
    reads = 0;
    rings = [];
    engine = new EventEngine({ notifyMinCommandMs: 0, idleQuietMs: 3000, idleMinActiveMs: 0 });
    engine.on("ring", (r) => rings.push(r.kind));
    questions = new ScreenQuestions({
      applies: (id) => id.startsWith("tmux:"),
      defers: () => hooks,
      read: async () => {
        reads++;
        return screen;
      },
      deliver: (e) => engine.onBackendEvent(e),
    });
  });
  afterEach(() => {
    questions.stop();
    vi.useRealTimers();
  });
  const show = async (next: PromptScreen | null, ms = 1000) => {
    screen = next;
    engine.onBackendEvent({ type: "screen-changed", sessionId: "tmux:%1" });
    questions.onScreenChanged("tmux:%1");
    await vi.advanceTimersByTimeAsync(ms);
  };
  const start = async () => {
    questions.onSessions(CLAUDE);
    await vi.advanceTimersByTimeAsync(0);
  };

  it("says Claude waits once a question is on its screen, and rings once", async () => {
    await start();
    expect(engine.stateOf("tmux:%1")).toBe("unknown");
    await show(ASKS);
    expect(engine.stateOf("tmux:%1")).toBe("blocked");
    await show(ASKS);
    expect(rings).toEqual(["blocked"]);
    // Answered: nothing is said of the work that follows.
    await show(TALKS);
    expect(engine.stateOf("tmux:%1")).toBe("unknown");
    // A later question rings again.
    await vi.advanceTimersByTimeAsync(5000);
    await show(PLAN);
    expect(rings).toEqual(["blocked", "blocked"]);
  });

  it("must not ring for a question already there at the start, or for one redrawn", async () => {
    screen = ASKS;
    await start();
    expect(engine.stateOf("tmux:%1")).toBe("blocked");
    expect(rings).toEqual([]);
    await show(TALKS);
    await show(ASKS);
    await show(TALKS);
    await show(ASKS);
    expect(engine.stateOf("tmux:%1")).toBe("blocked");
    expect(rings.length).toBeLessThanOrEqual(1);
  });

  it("must not take Claude's or the owner's own numbered lists for a question", async () => {
    await start();
    for (const name of ["user-numbered-list", "reply-checklist", "bash-denied-scrollback"]) {
      await show(screenOf(`claude-2.1.353-${name}`));
      expect(engine.stateOf("tmux:%1")).toBe("unknown");
    }
    expect(rings).toEqual([]);
  });

  it("leaves the end of a turn to the quiet-screen ring", async () => {
    await start();
    await show(TALKS);
    await vi.advanceTimersByTimeAsync(4000);
    engine.tick();
    expect(rings).toEqual(["idle"]);
  });

  it("reads nothing while the hooks speak, and looks again once they stop", async () => {
    hooks = true;
    screen = ASKS;
    await start();
    await show(ASKS);
    expect(reads).toBe(0);
    hooks = false;
    questions.onHookState("tmux:%1", "unknown");
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.stateOf("tmux:%1")).toBe("blocked");
  });

  it("must not talk over a terminal that reports the state itself, even mid-read", async () => {
    questions.onSessions(CLAUDE);
    vi.advanceTimersByTime(0);
    engine.onBackendEvent({ type: "agent-state", sessionId: "tmux:%1", state: "blocked", at: 1 });
    questions.onTerminalState("tmux:%1", "blocked");
    await show(TALKS);
    expect(engine.stateOf("tmux:%1")).toBe("blocked");
  });

  it("must not talk over a terminal that spoke before the session was listed", async () => {
    engine.onBackendEvent({ type: "agent-state", sessionId: "tmux:%1", state: "blocked", at: 1 });
    questions.onTerminalState("tmux:%1", "blocked");
    await start();
    expect(reads).toBe(0);
    expect(engine.stateOf("tmux:%1")).toBe("blocked");
  });

  it("lets the question go when Claude leaves the pane", async () => {
    await start();
    await show(ASKS);
    questions.onSessions([{ id: "tmux:%1" }]);
    expect(engine.stateOf("tmux:%1")).toBe("unknown");
    reads = 0;
    await show(ASKS);
    expect(reads).toBe(0);
  });

  it("rings for the question of a Claude started again in the same pane", async () => {
    await start();
    await show(ASKS);
    questions.onSessions([{ id: "tmux:%1" }]);
    screen = TALKS;
    await start();
    await vi.advanceTimersByTimeAsync(5000);
    await show(PLAN);
    expect(rings).toEqual(["blocked", "blocked"]);
  });

  it("sees a question drawn just after a failed read without waiting for the retry", async () => {
    await start();
    await show(null);
    await show(ASKS);
    expect(engine.stateOf("tmux:%1")).toBe("blocked");
  });

  it("reads a busy screen at most once a second, and tries a failed read again", async () => {
    await start();
    reads = 0;
    for (let i = 0; i < 20; i++) await show(TALKS, 100);
    expect(reads).toBeLessThanOrEqual(2);
    await show(null);
    screen = ASKS;
    await vi.advanceTimersByTimeAsync(5000);
    expect(engine.stateOf("tmux:%1")).toBe("blocked");
  });

  it("must not read other agents, shells, or terminals that report their own", async () => {
    questions.onSessions([
      { id: "tmux:%2", agent: { kind: "codex" } },
      { id: "tmux:%3" },
      { id: "herdr:p1", agent: { kind: "claude" } },
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toBe(0);
  });
});
