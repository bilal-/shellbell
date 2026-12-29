import {
  existsSync,
  type FSWatcher,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentState, BackendEvent } from "../src/backends/types.js";
import { CLAUDE_HOOK_FORMAT } from "../src/claude-hook.js";
import {
  type ClaudeHookState,
  ClaudeHookStates,
  parseClaudeHookRecord,
  processStartedAt,
} from "../src/claude-hook-state.js";
import type { ConversationReference } from "../src/conversation/reference.js";
import { DialogWatch } from "../src/dialog-watch.js";
import { EventEngine, type Ring } from "../src/events.js";

type AgentStateEvent = Extract<BackendEvent, { type: "agent-state" }>;

const MAIN = "0b6f1c2e-3d4a-4b5c-8d9e-0f1a2b3c4d5e";
const NESTED = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const PANE = "herdr:term_a";
const OTHER_PANE = "herdr:term_b";
/** How long a read process start time stands in `ClaudeHookStates`. */
const STARTED_CACHE_MS = 20_000;
const MARKERS: Record<string, string> = { [PANE]: "w1:p1", [OTHER_PANE]: "w1:p2" };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-claude-state-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Writes a session's file as the hook would, at a given time in milliseconds. */
function report(
  session: string,
  state: ClaudeHookState,
  at: number,
  {
    pane = "w1:p1",
    pid = 100,
    event = "PreToolUse",
    since = at,
    done = 0,
    tmux = "",
    turnAt,
  }: {
    pane?: string;
    pid?: number;
    event?: string;
    since?: number;
    done?: number;
    tmux?: string;
    /** When the turn the file shows started, by the hook's clock. */
    turnAt?: number;
  } = {},
) {
  const path = join(dir, `${session}.state`);
  const record = {
    state,
    event,
    since,
    by: null,
    tool: null,
    done,
    pid,
    ...(turnAt !== undefined && { turn: { state: "working", event: "-", at: turnAt } }),
  };
  writeFileSync(
    path,
    `${CLAUDE_HOOK_FORMAT}\n${JSON.stringify({ ...record, tmux_pane: tmux, iterm: "", herdr_pane: pane })}\n`,
  );
  utimesSync(path, at / 1000, at / 1000);
}

function harness(
  o: {
    proven?: Record<string, string | null>;
    alive?: (pid: number) => boolean;
    startedAt?: (pid: number) => number | null;
    dialog?: () => boolean | null | "unclear" | { draft: string };
    sessions?: string[];
    markers?: Record<string, { herdr?: string; tmuxPane?: string }>;
    /** Makes the next native lookup fail (throw) or time out (never answer). */
    lookup?: () => "ok" | "fail" | "hang";
  } = {},
) {
  let now = 1_000_000;
  const delivered: AgentStateEvent[] = [];
  const proven: Record<string, string | null> = { [PANE]: MAIN, [OTHER_PANE]: null, ...o.proven };
  let proofs = 0;
  let reads = 0;
  let everShown = false;
  const states = new ClaudeHookStates({
    dir,
    sessions: () => o.sessions ?? [PANE, OTHER_PANE],
    markers: (id) => (o.markers ? o.markers[id] : MARKERS[id] ? { herdr: MARKERS[id] } : undefined),
    reference: async (id, signal): Promise<ConversationReference | null> => {
      proofs++;
      const how = o.lookup?.() ?? "ok";
      if (how === "fail") throw new Error("lookup failed");
      if (how === "hang")
        return new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve(null), { once: true }),
        );
      const session = proven[id];
      return session ? { agent: "claude", kind: "id", value: session, owner: "o" } : null;
    },
    deliver: (e) => delivered.push(e),
    ...(o.dialog && {
      dialogShown: async () => {
        reads++;
        const shown = o.dialog!();
        if (typeof shown !== "boolean") return shown;
        everShown ||= shown;
        // A question that was up and is gone leaves Claude's input box in its place.
        return shown ? "dialog" : everShown ? { draft: "" } : "unclear";
      },
    }),
    now: () => now,
    alive: o.alive ?? (() => true),
    startedAt: o.startedAt ?? (() => null),
    pollMs: 0,
    watch: false,
  });
  const backend = (state: AgentState, sessionId = PANE) =>
    states.onBackendState({ type: "agent-state", sessionId, state, agent: "claude", at: now });
  const settle = async () => {
    states.refresh();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    states.refresh();
  };
  return {
    states,
    delivered,
    proven,
    backend,
    settle,
    proofs: () => proofs,
    reads: () => reads,
    states_: () =>
      delivered.map((e) => `${e.sessionId === PANE ? "" : `${e.sessionId} `}${e.state}`),
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

describe("parseClaudeHookRecord", () => {
  it("reads the hook's own file and refuses anything else", () => {
    const fields = {
      state: "blocked",
      event: "PermissionRequest",
      since: 3,
      by: "a1",
      tool: "Bash",
      done: 2,
      pid: 42,
      tmux_pane: "%3",
      iterm: "w0t1p0:ABCD-EF",
      herdr_pane: "w1:p1",
      calls: [{ id: "toolu_1", agent: null, tool: "Bash" }],
    };
    const file = (value: object) => `${CLAUDE_HOOK_FORMAT}\n${JSON.stringify(value)}\n`;
    expect(parseClaudeHookRecord(`${MAIN}.state`, file(fields), 5)).toEqual({
      session: MAIN,
      state: "blocked",
      event: "PermissionRequest",
      since: 3,
      done: 2,
      turn: "working",
      pid: 42,
      time: 5,
      turnAt: 0,
      tmuxPane: "%3",
      iterm: "abcd-ef",
      herdr: "w1:p1",
    });
    expect(parseClaudeHookRecord("x.state", file(fields), 5)).toBeNull();
    for (const broken of [
      { ...fields, state: "asleep" },
      { ...fields, pid: "x" },
      { ...fields, pid: 0 },
      { ...fields, pid: 1 },
      { ...fields, done: -1 },
      { ...fields, since: undefined },
    ])
      expect(parseClaudeHookRecord(`${MAIN}.state`, file(broken), 5)).toBeNull();
    expect(
      parseClaudeHookRecord(`${MAIN}.state`, `other 1\n${JSON.stringify(fields)}`, 5),
    ).toBeNull();
    expect(parseClaudeHookRecord(`${MAIN}.state`, `${CLAUDE_HOOK_FORMAT}\n{`, 5)).toBeNull();
    // The first version's files are not this one's.
    const v1 = "shellbell-claude-state 1\nstate=done\nevent=Stop\npid=4\n";
    expect(parseClaudeHookRecord(`${MAIN}.state`, v1, 5)).toBeNull();
  });
});

describe("ClaudeHookStates", () => {
  it("passes the terminal's reports through unchanged while no hook has reported", () => {
    const h = harness();
    h.backend("working");
    h.backend("done");
    expect(h.states_()).toEqual(["working", "done"]);
    expect(h.proofs()).toBe(0);
  });

  it("a fresh hook report wins over the screen: a question Herdr calls done is waiting", async () => {
    const h = harness({ dialog: () => true });
    h.backend("working");
    report(MAIN, "blocked", h.now(), { event: "PreToolUse" });
    await h.settle();
    expect(h.states.hookState(PANE)).toBe("blocked");
    // Herdr reports the multi-select question done right after: the hook still says waiting,
    // and the screen, read once the hook has been quiet a moment, shows it still up. Its report has the screen read once more.
    h.advance(500);
    h.backend("done");
    h.advance(5000);
    await h.settle();
    expect(h.reads()).toBe(2);
    expect(h.states_()).toEqual(["working", "blocked"]);
    // While it stays up the screen is read again only now and then.
    h.advance(5000);
    await h.settle();
    expect(h.reads()).toBe(2);
    h.advance(15_000);
    await h.settle();
    expect(h.reads()).toBe(3);
    // Claude asked; the owner answers and Claude works again, then finishes.
    h.advance(1000);
    report(MAIN, "working", h.now());
    await h.settle();
    h.advance(1000);
    report(MAIN, "done", h.now(), { event: "Stop" });
    await h.settle();
    expect(h.states_()).toEqual(["working", "blocked", "working", "done"]);
  });

  it("closes a question the screen shows gone, as when the owner said no", async () => {
    let shown: boolean | null = true;
    const h = harness({ dialog: () => shown });
    h.backend("blocked");
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    // Herdr sees the dialog itself, but may go on saying so: read now and then.
    h.advance(20_000);
    await h.settle();
    expect(h.reads()).toBe(2);
    // The owner says no: no hook runs, Herdr reports idle, the screen shows no question.
    shown = false;
    h.advance(1000);
    h.backend("idle");
    await h.settle();
    expect(h.reads()).toBe(3);
    expect(h.states_()).toEqual(["blocked", "idle"]);
    // The next question is a new one.
    h.advance(1000);
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "idle", "blocked"]);
  });

  it("in a terminal with no agent state, reads the screen for a question's end", async () => {
    let shown: boolean | null = null;
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PreToolUse" });
    await h.settle();
    // Read at once, so a question answered within moments is seen before it goes.
    expect(h.reads()).toBe(1);
    // An unread screen keeps the question and is read again soon.
    shown = true;
    h.advance(2000);
    await h.settle();
    expect(h.reads()).toBe(2);
    // Shown, then gone: a changed screen is read again soon, and closes it.
    shown = false;
    h.states.onScreenChanged(PANE);
    await h.settle();
    expect(h.reads()).toBe(2);
    h.advance(1000);
    await h.settle();
    expect(h.reads()).toBe(3);
    // The question's turn goes on, as the hook's file says it was working behind it.
    expect(h.states_()).toEqual(["blocked", "working"]);
  });

  it("must not fire: a question the screen never showed, such as one too tall to read, stays open", async () => {
    const h = harness({ dialog: () => false });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    h.advance(60_000);
    await h.settle();
    expect(h.reads()).toBeGreaterThan(0);
    expect(h.states_()).toEqual(["blocked"]);
  });

  it("never closes a question it can't read off the screen, such as an MCP form", async () => {
    const h = harness({ dialog: () => false });
    h.backend("idle");
    report(MAIN, "blocked", h.now(), { event: "Notification" });
    await h.settle();
    h.advance(60_000);
    await h.settle();
    expect(h.reads()).toBe(0);
    expect(h.states_()).toEqual(["idle", "blocked"]);
  });

  it("a terminal flickering to working after Claude finished doesn't start a turn", async () => {
    const h = harness();
    h.backend("working");
    report(MAIN, "done", h.now(), { event: "Stop" });
    await h.settle();
    h.advance(500);
    h.backend("working");
    h.advance(10_000);
    h.backend("idle");
    h.advance(10_000);
    await h.settle();
    // Idle after done is still finished: no new turn, so no ring.
    expect(h.states_()).toEqual(["working", "done", "idle"]);
    // With the hook silent for long, as when hooks were turned off, the terminal is believed.
    h.advance(5 * 60_000);
    h.backend("working");
    expect(h.states_()).toEqual(["working", "done", "idle", "working"]);
  });

  it("a whole turn Herdr keeps calling done still works and finishes", async () => {
    const h = harness();
    h.backend("done");
    report(MAIN, "working", h.now() + 10, { event: "UserPromptSubmit" });
    h.advance(10);
    await h.settle();
    h.advance(60_000);
    report(MAIN, "done", h.now(), { event: "Stop" });
    await h.settle();
    expect(h.states_()).toEqual(["done", "working", "done"]);
  });

  it("must not fire: another session's hook doesn't change this pane", async () => {
    const h = harness();
    h.backend("working");
    // A nested `claude -p` in this pane inherits its markers, but the pane runs MAIN.
    report(NESTED, "done", h.now(), { pid: 200, event: "Stop" });
    await h.settle();
    expect(h.states.hookState(PANE)).toBeNull();
    // A session in another pane names that pane, which is proven to run no Claude session.
    report(MAIN, "blocked", h.now(), { pane: "w1:p2" });
    await h.settle();
    expect(h.states.hookState(OTHER_PANE)).toBeNull();
    expect(h.states_()).toEqual(["working"]);
  });

  it("the pane's own session wins over a newer report from a nested one", async () => {
    const h = harness();
    report(MAIN, "working", h.now(), { pid: 100 });
    await h.settle();
    h.advance(100);
    report(NESTED, "done", h.now(), { pid: 200, event: "Stop" });
    await h.settle();
    h.advance(3000);
    await h.settle();
    expect(h.states.hookState(PANE)).toBe("working");
    expect(h.states_()).toEqual(["working"]);
  });

  it("must not fire: a stale or dead hook falls back to the screen", async () => {
    let alive = true;
    const h = harness({ alive: () => alive });
    h.backend("idle");
    report(MAIN, "working", h.now());
    await h.settle();
    expect(h.states_()).toEqual(["idle", "working"]);
    // No hook event for ten minutes: Claude's word on working no longer stands.
    h.advance(10 * 60_000);
    await h.settle();
    expect(h.states_()).toEqual(["idle", "working", "idle"]);
    // A question stands longer, but not past its Claude process.
    report(MAIN, "blocked", h.now());
    await h.settle();
    expect(h.states.hookState(PANE)).toBe("blocked");
    alive = false;
    await h.settle();
    expect(h.states.hookState(PANE)).toBeNull();
    expect(h.states_()).toEqual(["idle", "working", "idle", "blocked", "idle"]);
    // The dead process's file is cleaned up.
    expect(existsSync(join(dir, `${MAIN}.state`))).toBe(false);
  });

  it("a pane with no terminal state of its own goes back to unknown when the hook goes", async () => {
    let alive = true;
    const h = harness({ alive: () => alive });
    report(MAIN, "done", h.now(), { event: "Stop" });
    await h.settle();
    alive = false;
    await h.settle();
    expect(h.states_()).toEqual(["done", "unknown"]);
  });

  it("believes the terminal when Claude stops without a hook, such as an interrupt", async () => {
    const h = harness();
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await h.settle();
    h.backend("working");
    // The owner presses Esc: Claude runs no Stop hook, Herdr sees it idle.
    h.advance(1000);
    h.backend("idle");
    expect(h.states_()).toEqual(["working"]);
    h.advance(2500);
    await h.settle();
    expect(h.states_()).toEqual(["working", "idle"]);
    // The next hook event takes over again.
    h.advance(1000);
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await h.settle();
    expect(h.states_()).toEqual(["working", "idle", "working"]);
  });

  it("a terminal still calling the pane working never closes an open question", async () => {
    const h = harness();
    h.backend("done");
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    h.advance(500);
    h.backend("working");
    h.advance(60_000);
    await h.settle();
    expect(h.states_()).toEqual(["done", "blocked"]);
  });

  it("proves the pane again when its newest report names a new session, such as after /clear", async () => {
    const h = harness();
    report(MAIN, "working", h.now(), { pid: 100 });
    await h.settle();
    expect(h.proofs()).toBe(1);
    h.advance(5000);
    rmSync(join(dir, `${MAIN}.state`));
    report(NESTED, "idle", h.now(), { pid: 100, event: "SessionStart" });
    h.proven[PANE] = NESTED;
    await h.settle();
    await h.settle();
    expect(h.proofs()).toBe(2);
    expect(h.states.hookState(PANE)).toBe("idle");
    expect(h.states_()).toEqual(["working", "idle"]);
  });

  it("keeps only the newest file of one Claude process", async () => {
    const h = harness();
    report(MAIN, "done", h.now() - 5000, { pid: 100 });
    report(NESTED, "idle", h.now(), { pid: 100 });
    await h.settle();
    expect(existsSync(join(dir, `${MAIN}.state`))).toBe(false);
    expect(existsSync(join(dir, `${NESTED}.state`))).toBe(true);
  });

  it("ignores files it didn't write and a folder that isn't there", async () => {
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, `${MAIN}.state`), "something else\nstate=blocked\npid=1\n");
    writeFileSync(join(dir, "notes.txt"), "x");
    const h = harness();
    await h.settle();
    expect(h.states.hookState(PANE)).toBeNull();
    rmSync(dir, { recursive: true });
    await h.settle();
    h.backend("idle");
    expect(h.states_()).toEqual(["idle"]);
    mkdirSync(dir);
  });
});

describe("ClaudeHookStates, proving and closing again", () => {
  const TMUX = "tmux:%1";
  const tmuxOnly = { sessions: [TMUX], markers: { [TMUX]: { tmuxPane: "%1" } } };

  it("must not fire: a pane that moved on stops following its old session (finding 5)", async () => {
    const h = harness({ ...tmuxOnly, proven: { [TMUX]: MAIN } });
    report(MAIN, "done", h.now(), { pane: "", tmux: "%1", event: "Stop" });
    await h.settle();
    expect(h.states.hookState(TMUX)).toBe("done");
    // Claude suspended to the shell: its process lives on and its file still names the pane.
    h.proven[TMUX] = null;
    h.advance(19_000);
    await h.settle();
    expect(h.states.hookState(TMUX)).toBe("done");
    h.advance(2000);
    await h.settle();
    await h.settle();
    expect(h.states.hookState(TMUX)).toBeNull();
    expect(h.states_()).toEqual([`${TMUX} done`, `${TMUX} unknown`]);
    // Proved again, and less and less often, while the file is there: not on every refresh.
    const proofs = h.proofs();
    for (let i = 0; i < 10; i++) {
      h.advance(1000);
      await h.settle();
    }
    expect(h.proofs() - proofs).toBeLessThanOrEqual(3);
  });

  it("must not fire: a process that took a gone Claude's ID doesn't keep its state", async () => {
    let started: number | null = null;
    const h = harness({ ...tmuxOnly, proven: { [TMUX]: MAIN }, startedAt: () => started });
    report(MAIN, "done", h.now(), { pane: "", tmux: "%1", event: "Stop" });
    await h.settle();
    expect(h.states.hookState(TMUX)).toBe("done");
    // Claude exits without its last hook; another process gets its ID a minute later.
    h.advance(60_000);
    started = h.now() - 1000;
    h.advance(STARTED_CACHE_MS);
    await h.settle();
    expect(h.states.hookState(TMUX)).toBeNull();
  });

  it("tries a failed proof again while Claude waits on a question (finding 6)", async () => {
    const h = harness({ proven: { [PANE]: null } });
    h.backend("working");
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    expect(h.proofs()).toBe(1);
    expect(h.states.hookState(PANE)).toBeNull();
    // The native reference was only late: the next try, with no new hook event, finds it.
    h.proven[PANE] = MAIN;
    h.advance(2500);
    await h.settle();
    await h.settle();
    expect(h.states.hookState(PANE)).toBe("blocked");
    expect(h.states_()).toEqual(["working", "blocked"]);
  });

  it("closes a permission question the screen showed and then lost, while Herdr says working (finding 8)", async () => {
    let shown: boolean | null = false;
    const h = harness({ dialog: () => shown });
    h.backend("working");
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    // Never seen on the screen: its absence proves nothing, as the dialog may be one Shellbell
    // can't read.
    h.advance(3000);
    await h.settle();
    expect(h.reads()).toBe(1);
    expect(h.states_()).toEqual(["working", "blocked"]);
    shown = true;
    h.advance(15_000);
    await h.settle();
    expect(h.reads()).toBe(2);
    // The owner turns it down; no hook runs and Herdr still says working.
    shown = false;
    h.states.onScreenChanged(PANE);
    h.advance(1000);
    await h.settle();
    await h.settle();
    expect(h.reads()).toBe(3);
    expect(h.states_()).toEqual(["working", "blocked", "working"]);
    // Other hook writes while that question stays the newest don't bring it back.
    h.advance(1000);
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest", since: h.now() - 20_000 });
    await h.settle();
    expect(h.states_()).toEqual(["working", "blocked", "working"]);
  });

  it("a new question read together with the last one's answer rings again", async () => {
    const h = harness();
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    h.advance(65_000);
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    expect(h.delivered.map((e) => [e.state, e.renew ?? false])).toEqual([
      ["blocked", false],
      ["blocked", true],
    ]);
  });

  it("must not fire: Herdr's done doesn't end a turn Claude left subagents running in", async () => {
    const h = harness();
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await h.settle();
    h.advance(15_000);
    report(MAIN, "working", h.now(), { event: "Stop" });
    await h.settle();
    h.advance(50);
    h.backend("done");
    h.advance(60_000);
    await h.settle();
    expect(h.states_()).toEqual(["working"]);
  });

  it("a turn finished between two reads still finishes before the next one (finding 11)", async () => {
    const h = harness();
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await h.settle();
    h.advance(60_000);
    // Stop and a queued prompt's UserPromptSubmit both landed before this read.
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit", done: 1 });
    await h.settle();
    expect(h.delivered.map((e) => [e.state, e.finished ?? false])).toEqual([
      ["working", false],
      ["done", true],
      ["working", false],
    ]);
    // A done read as such is Claude's own word too, so no screen read can hold it back.
    h.advance(1000);
    report(MAIN, "done", h.now(), { event: "Stop", done: 2 });
    await h.settle();
    expect(h.delivered.at(-1)).toMatchObject({ state: "done", finished: true });
    // Counted once: the next read of the same file says nothing new.
    h.advance(1000);
    await h.settle();
    expect(h.delivered).toHaveLength(4);
  });

  it("must not fire: the first read of a session's count is no finished turn", async () => {
    const h = harness();
    h.backend("working");
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit", done: 7 });
    await h.settle();
    expect(h.delivered.map((e) => e.state)).toEqual(["working"]);
  });

  it("an interrupted turn goes idle quietly (finding 7)", async () => {
    const h = harness();
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await h.settle();
    h.advance(30_000);
    report(MAIN, "idle", h.now(), { event: "Interrupt" });
    await h.settle();
    expect(h.delivered.map((e) => [e.state, e.quiet ?? false])).toEqual([
      ["working", false],
      ["idle", true],
    ]);
  });
});

describe("ClaudeHookStates, Gemini review", () => {
  const TMUX = "tmux:%1";
  const tmuxOnly = { sessions: [TMUX], markers: { [TMUX]: { tmuxPane: "%1" } } };

  it("closes a permission question the owner answered within a moment (Gemini 2)", async () => {
    let shown: boolean | null = true;
    const h = harness({ ...tmuxOnly, proven: { [TMUX]: MAIN }, dialog: () => shown });
    report(MAIN, "blocked", h.now(), { pane: "", tmux: "%1", event: "PermissionRequest" });
    await h.settle();
    expect(h.states.hookState(TMUX)).toBe("blocked");
    // The owner says no a second later: no hook runs, the dialog goes from the screen.
    h.advance(1000);
    shown = false;
    h.states.onScreenChanged(TMUX);
    await h.settle();
    h.advance(60_000);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual([`${TMUX} blocked`, `${TMUX} working`]);
  });

  for (const how of ["fail", "hang"] as const)
    it(`keeps the proven session through a lookup that ${how === "fail" ? "fails" : "times out"} (Gemini 5)`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      let lookup: "ok" | "fail" | "hang" = "ok";
      const h = harness({ ...tmuxOnly, proven: { [TMUX]: MAIN }, lookup: () => lookup });
      report(MAIN, "working", h.now(), { pane: "", tmux: "%1", event: "UserPromptSubmit" });
      await h.settle();
      expect(h.states.hookState(TMUX)).toBe("working");
      lookup = how;
      h.advance(20_000);
      await h.settle();
      if (how === "hang") {
        vi.advanceTimersByTime(5000);
        h.advance(5000);
      }
      await h.settle();
      await h.settle();
      expect(h.states.hookState(TMUX)).toBe("working");
      expect(h.states_()).toEqual([`${TMUX} working`]);
      // Not tried again at once in a loop: it waits a moment first.
      const proofs = h.proofs();
      await h.settle();
      expect(h.proofs()).toBe(proofs);
      lookup = "ok";
      h.advance(2500);
      await h.settle();
      await h.settle();
      expect(h.proofs()).toBe(proofs + 1);
      expect(h.states_()).toEqual([`${TMUX} working`]);
    });

  it("must not fire: a pane whose lookups keep failing stops following its session in the end", async () => {
    let lookup: "ok" | "fail" = "ok";
    const h = harness({ ...tmuxOnly, proven: { [TMUX]: MAIN }, lookup: () => lookup });
    report(MAIN, "done", h.now(), { pane: "", tmux: "%1", event: "Stop" });
    await h.settle();
    lookup = "fail";
    for (let i = 0; i < 60; i++) {
      h.advance(2500);
      await h.settle();
    }
    expect(h.states.hookState(TMUX)).toBeNull();
  });
});

describe("with the event engine, in a terminal with no agent state", () => {
  it("rings for the first question of a session proved late (Gemini 8a)", async () => {
    const h = harness();
    let clock = 0;
    const engine = new EventEngine({
      notifyMinCommandMs: 1000,
      idleQuietMs: 4000,
      idleMinActiveMs: 1500,
      now: () => clock,
    });
    const rings: Ring[] = [];
    engine.on("ring", (r) => rings.push(r));
    let proven: string | null = null;
    const TMUX = "tmux:%1";
    const states = new ClaudeHookStates({
      dir,
      sessions: () => [TMUX],
      markers: () => ({ tmuxPane: "%1" }),
      reference: async () =>
        proven ? { agent: "claude", kind: "id", value: proven, owner: "o" } : null,
      deliver: (e) => engine.onBackendEvent(e),
      now: () => h.now(),
      alive: () => true,
      startedAt: () => null,
      pollMs: 0,
      watch: false,
    });
    const settle = async () => {
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    // Claude starts with a prompt; its conversation can't be proved yet.
    report(MAIN, "working", h.now(), { pane: "", tmux: "%1", event: "UserPromptSubmit" });
    await settle();
    expect(states.hookState(TMUX)).toBeNull();
    // It asks before the next proof, which then finds the session.
    h.advance(1500);
    clock = 1500;
    report(MAIN, "blocked", h.now(), { pane: "", tmux: "%1", event: "PermissionRequest" });
    proven = MAIN;
    h.advance(1000);
    clock = 2500;
    await settle();
    await settle();
    expect(engine.stateOf(TMUX)).toBe("blocked");
    expect(rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
    states.stop();
  });

  it("must not fire: a question that rang doesn't ring again when its pane is proved again", async () => {
    const h = harness();
    const engine = new EventEngine({
      notifyMinCommandMs: 1000,
      idleQuietMs: 4000,
      idleMinActiveMs: 1500,
      now: () => 0,
    });
    const rings: Ring[] = [];
    engine.on("ring", (r) => rings.push(r));
    let proven: string | null = MAIN;
    const TMUX = "tmux:%1";
    const states = new ClaudeHookStates({
      dir,
      sessions: () => [TMUX],
      markers: () => ({ tmuxPane: "%1" }),
      reference: async () =>
        proven ? { agent: "claude", kind: "id", value: proven, owner: "o" } : null,
      deliver: (e) => engine.onBackendEvent(e),
      now: () => h.now(),
      alive: () => true,
      startedAt: () => null,
      pollMs: 0,
      watch: false,
    });
    const settle = async () => {
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    report(MAIN, "working", h.now(), { pane: "", tmux: "%1", event: "UserPromptSubmit" });
    await settle();
    h.advance(1000);
    report(MAIN, "blocked", h.now(), { pane: "", tmux: "%1", event: "PermissionRequest" });
    await settle();
    expect(rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
    // Re-proofs find no session for long enough to drop it (a moment mid-turn proves nothing),
    // then find it again: the same question.
    proven = null;
    h.advance(21_000);
    for (let i = 0; i < 30 && engine.stateOf(TMUX) === "blocked"; i++) {
      h.advance(2500);
      await settle();
    }
    expect(engine.stateOf(TMUX)).not.toBe("blocked");
    proven = MAIN;
    for (let i = 0; i < 30 && engine.stateOf(TMUX) !== "blocked"; i++) {
      h.advance(2500);
      await settle();
    }
    expect(engine.stateOf(TMUX)).toBe("blocked");
    expect(rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
    states.stop();
  });

  it("must not fire: a question already open when Shellbell first sees the pane doesn't ring", async () => {
    const h = harness();
    const engine = new EventEngine({
      notifyMinCommandMs: 1000,
      idleQuietMs: 4000,
      idleMinActiveMs: 1500,
      now: () => 0,
    });
    const rings: Ring[] = [];
    engine.on("ring", (r) => rings.push(r));
    report(MAIN, "blocked", h.now() - 60_000, {
      pane: "",
      tmux: "%1",
      event: "PermissionRequest",
    });
    const states = new ClaudeHookStates({
      dir,
      sessions: () => ["tmux:%1"],
      markers: () => ({ tmuxPane: "%1" }),
      reference: async () => ({ agent: "claude", kind: "id", value: MAIN, owner: "o" }),
      deliver: (e) => engine.onBackendEvent(e),
      now: () => h.now(),
      alive: () => true,
      startedAt: () => null,
      pollMs: 0,
      watch: false,
    });
    states.refresh();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    states.refresh();
    expect(engine.stateOf("tmux:%1")).toBe("blocked");
    expect(rings).toEqual([]);
    states.stop();
  });
});

describe("a long turn or question in a terminal with no agent state (tmux, iTerm2)", () => {
  const TMUX = "tmux:%1";
  function setup(alive: () => boolean, startedAt: () => number | null) {
    const h = harness();
    let clock = 0;
    const engine = new EventEngine({
      notifyMinCommandMs: 1000,
      idleQuietMs: 4000,
      idleMinActiveMs: 1500,
      now: () => clock,
    });
    const rings: Ring[] = [];
    engine.on("ring", (r) => rings.push(r));
    const states = new ClaudeHookStates({
      dir,
      sessions: () => [TMUX],
      markers: () => ({ tmuxPane: "%1" }),
      reference: async () => ({ agent: "claude", kind: "id", value: MAIN, owner: "o" }),
      deliver: (e) => engine.onBackendEvent(e),
      now: () => h.now(),
      alive,
      startedAt,
      pollMs: 0,
      watch: false,
    });
    onTestFinished(() => states.stop());
    const settle = async () => {
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    /** Time passing in steps, as the service's poll reads the folder every second. */
    const wait = async (ms: number) => {
      for (let left = ms; left > 0; left -= 30_000) {
        const step = Math.min(30_000, left);
        h.advance(step);
        clock += step;
        await settle();
      }
    };
    return { h, engine, rings, states, settle, wait };
  }

  it("a twelve-minute tool call still rings finished when Claude stops", async () => {
    const t = setup(
      () => true,
      () => 1_000_000 - 60_000,
    );
    report(MAIN, "working", t.h.now(), { pane: "", tmux: "%1", event: "PreToolUse" });
    await t.settle();
    expect(t.engine.stateOf(TMUX)).toBe("running");
    // One Bash call runs twelve minutes: no hook event the whole time.
    await t.wait(12 * 60_000);
    expect(t.states.hookState(TMUX)).toBe("working");
    expect(t.engine.stateOf(TMUX)).toBe("running");
    report(MAIN, "done", t.h.now(), { pane: "", tmux: "%1", event: "Stop", done: 1 });
    await t.settle();
    expect(t.engine.stateOf(TMUX)).toBe("finished");
    expect(t.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
  });

  it("a question left open for 31 minutes is still waiting", async () => {
    const t = setup(
      () => true,
      () => 1_000_000 - 60_000,
    );
    report(MAIN, "working", t.h.now(), { pane: "", tmux: "%1", event: "UserPromptSubmit" });
    await t.settle();
    t.h.advance(1000);
    report(MAIN, "blocked", t.h.now(), { pane: "", tmux: "%1", event: "PermissionRequest" });
    await t.settle();
    expect(t.engine.stateOf(TMUX)).toBe("blocked");
    await t.wait(31 * 60_000);
    expect(t.states.hookState(TMUX)).toBe("blocked");
    expect(t.engine.stateOf(TMUX)).toBe("blocked");
    expect(t.rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
  });

  it("must not fire: a Claude that died mid-turn doesn't stay working", async () => {
    let alive = true;
    const t = setup(
      () => alive,
      () => 1_000_000 - 60_000,
    );
    report(MAIN, "working", t.h.now(), { pane: "", tmux: "%1", event: "PreToolUse" });
    await t.settle();
    expect(t.engine.stateOf(TMUX)).toBe("running");
    // Killed with no last hook: its process is gone.
    await t.wait(60_000);
    alive = false;
    await t.wait(1000);
    expect(t.states.hookState(TMUX)).toBeNull();
    expect(t.engine.stateOf(TMUX)).not.toBe("running");
    expect(t.rings).toEqual([]);
  });

  it("must not fire: a turn whose process can't be told from another still ages out", async () => {
    const t = setup(
      () => true,
      () => null,
    );
    report(MAIN, "working", t.h.now(), { pane: "", tmux: "%1", event: "PreToolUse" });
    await t.settle();
    expect(t.engine.stateOf(TMUX)).toBe("running");
    await t.wait(10 * 60_000);
    expect(t.states.hookState(TMUX)).toBeNull();
    expect(t.engine.stateOf(TMUX)).not.toBe("running");
    expect(t.rings).toEqual([]);
  });
});

describe("with the dialog watch and the event engine", () => {
  it("rings once for a question the hook reports, and once when the turn ends", async () => {
    const h = harness();
    let clock = 0;
    const engine = new EventEngine({
      notifyMinCommandMs: 1000,
      idleQuietMs: 4000,
      idleMinActiveMs: 1500,
      now: () => clock,
    });
    const rings: Ring[] = [];
    engine.on("ring", (r) => rings.push(r));
    const composer = { cursor: { x: 0, y: 0 }, lines: [{ r: [{ t: "> " }] }] };
    const watch = new DialogWatch({
      read: async () => composer as never,
      deliver: (e) => engine.onBackendEvent(e),
      now: () => clock,
    });
    const states = new ClaudeHookStates({
      dir,
      sessions: () => [PANE],
      markers: () => ({ herdr: "w1:p1" }),
      reference: async () => ({ agent: "claude", kind: "id", value: MAIN, owner: "o" }),
      deliver: (e) => watch.onAgentState(e),
      now: () => h.now(),
      alive: () => true,
      startedAt: () => null,
      pollMs: 0,
      watch: false,
    });
    const settle = async () => {
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    states.onBackendState({ type: "agent-state", sessionId: PANE, state: "idle", at: 0 });
    await settle();
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await settle();
    clock = 5000;
    h.advance(5000);
    report(MAIN, "blocked", h.now(), { event: "PreToolUse" });
    await settle();
    expect(engine.stateOf(PANE)).toBe("blocked");
    // Herdr calls the multi-select question done; the hook's question stands, no second ring.
    h.advance(200);
    states.onBackendState({ type: "agent-state", sessionId: PANE, state: "done", at: 0 });
    await settle();
    expect(engine.stateOf(PANE)).toBe("blocked");
    expect(rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
    h.advance(10_000);
    clock = 20_000;
    report(MAIN, "working", h.now(), { event: "PostToolUse" });
    await settle();
    clock = 30_000;
    h.advance(10_000);
    report(MAIN, "done", h.now(), { event: "Stop" });
    await settle();
    expect(engine.stateOf(PANE)).toBe("finished");
    expect(rings.map((r) => r.reason)).toEqual(["agent-blocked", "agent-finished"]);
    states.stop();
    watch.stop();
  });
  it("rings for a turn finished between two reads, and not for an interrupted one", async () => {
    const h = harness();
    let clock = 0;
    const engine = new EventEngine({
      notifyMinCommandMs: 1000,
      idleQuietMs: 4000,
      idleMinActiveMs: 1500,
      now: () => clock,
    });
    const rings: Ring[] = [];
    engine.on("ring", (r) => rings.push(r));
    // The screen shows Claude busy with the queued prompt already.
    const busy = {
      cursor: { x: 0, y: 0 },
      lines: [{ r: [{ t: "✻ Working… (esc to interrupt)" }] }],
    };
    const watch = new DialogWatch({
      read: async () => busy as never,
      deliver: (e) => engine.onBackendEvent(e),
      now: () => clock,
    });
    const states = new ClaudeHookStates({
      dir,
      sessions: () => [PANE],
      markers: () => ({ herdr: "w1:p1" }),
      reference: async () => ({ agent: "claude", kind: "id", value: MAIN, owner: "o" }),
      deliver: (e) => watch.onAgentState(e),
      now: () => h.now(),
      alive: () => true,
      startedAt: () => null,
      pollMs: 0,
      watch: false,
    });
    const settle = async () => {
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await settle();
    clock = 60_000;
    h.advance(60_000);
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit", done: 1 });
    await settle();
    expect(rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    expect(engine.stateOf(PANE)).toBe("running");
    clock = 120_000;
    h.advance(60_000);
    report(MAIN, "idle", h.now(), { event: "Interrupt", done: 1 });
    await settle();
    expect(rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    expect(engine.stateOf(PANE)).toBe("finished");
    states.stop();
    watch.stop();
  });
});

describe("ClaudeHookStates: a question answered while its command still runs", () => {
  it("stops waiting once a phone answered, though no read had found the question", async () => {
    // The first read comes before Claude has drawn the dialog; the phone's own read then finds it.
    let shown: false | { draft: string } = false;
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    expect(h.states_()).toEqual(["blocked"]);
    h.advance(5000);
    shown = { draft: "" };
    h.states.onAnswered(PANE);
    await h.settle();
    await h.settle();
    // The approved command runs on for minutes, and no hook has said anything since.
    expect(h.states_()).toEqual(["blocked", "working"]);
  });

  it("reads again without a redraw while the answered question is still drawn", async () => {
    let shown = true;
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    h.advance(5000);
    h.states.onAnswered(PANE);
    await h.settle();
    expect(h.states_()).toEqual(["blocked"]);
    shown = false;
    h.advance(1000);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working"]);
  });

  it("must not fire: the question after the one answered is still waiting", async () => {
    let shown: false | { draft: string } = false;
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    h.advance(1000);
    shown = { draft: "" };
    h.states.onAnswered(PANE);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working"]);
    h.advance(3000);
    shown = false;
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    h.advance(60_000);
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working", "blocked"]);
  });

  it("closes a question it never read once Claude's input box is back for good", async () => {
    // Too tall to read, and answered at the computer; the approved command runs on.
    let shown: boolean | { draft: string } = false;
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    h.advance(20_000);
    await h.settle();
    expect(h.states_()).toEqual(["blocked"]);
    shown = { draft: "" };
    h.states.onScreenChanged(PANE);
    h.advance(1000);
    await h.settle();
    expect(h.states_()).toEqual(["blocked"]);
    h.advance(3000);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working"]);
  });

  it("must not fire: a question not drawn yet, or held back while the owner types", async () => {
    let shown: boolean | { draft: string } = { draft: "" };
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    for (const draft of ["f", "fix", "fix the"]) {
      shown = { draft };
      h.states.onScreenChanged(PANE);
      h.advance(3000);
      await h.settle();
    }
    expect(h.reads()).toBe(4);
    shown = true;
    h.advance(3000);
    await h.settle();
    h.advance(60_000);
    await h.settle();
    expect(h.states_()).toEqual(["blocked"]);
  });

  it("must not fire: the next of two queued questions is still waiting", async () => {
    // Claude asked both at once and draws the second only after the first is answered.
    let shown = true;
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    h.advance(5000);
    shown = false;
    h.states.onAnswered(PANE);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working"]);
    shown = true;
    h.advance(1000);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working", "blocked"]);
    // Answered too: closed for good, and the screen is left alone after a while.
    shown = false;
    h.states.onScreenChanged(PANE);
    for (let i = 0; i < 20; i++) {
      h.advance(1000);
      await h.settle();
    }
    expect(h.states_()).toEqual(["blocked", "working", "blocked", "working"]);
    const reads = h.reads();
    for (let i = 0; i < 60; i++) {
      h.states.onScreenChanged(PANE);
      h.advance(1000);
      await h.settle();
    }
    expect(h.reads() - reads).toBeLessThanOrEqual(5);
  });

  it("doesn't keep reading for a later question it can't read", async () => {
    let shown: boolean | "unclear" = true;
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    shown = false;
    h.states.onAnswered(PANE);
    h.advance(1000);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working"]);
    h.advance(60_000);
    shown = "unclear";
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    const reads = h.reads();
    for (let i = 0; i < 40; i++) {
      h.advance(250);
      await h.settle();
    }
    expect(h.reads()).toBe(reads);
    expect(h.states_()).toEqual(["blocked", "working", "blocked"]);
  });

  it("stops waiting though Herdr goes on calling the pane blocked", async () => {
    let shown: boolean | { draft: string } = true;
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    h.backend("blocked");
    await h.settle();
    h.advance(5000);
    shown = { draft: "" };
    h.states.onScreenChanged(PANE);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working"]);
  });

  it("waits again when Herdr sees the next question come up, though Shellbell can't read it", async () => {
    let shown: boolean | "unclear" | { draft: string } = true;
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    h.backend("blocked");
    await h.settle();
    h.advance(5000);
    shown = false;
    h.states.onAnswered(PANE);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working"]);
    // Must not fire: Herdr only saying again what it said before the answer.
    h.advance(2000);
    h.backend("blocked");
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working"]);
    // The next question, with its highlighted choice cut off by the pane's edge.
    h.backend("working");
    h.advance(1000);
    shown = "unclear";
    h.backend("blocked");
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working", "blocked"]);
    // Answered at the computer: the input box is back.
    h.advance(2000);
    shown = { draft: "" };
    h.states.onScreenChanged(PANE);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working", "blocked", "working"]);
  });

  it("must not fire: a question Herdr sees and Shellbell can't read stays open", async () => {
    const h = harness({ dialog: () => false });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    h.backend("blocked");
    await h.settle();
    for (let i = 0; i < 30; i++) {
      h.states.onScreenChanged(PANE);
      h.advance(1000);
      await h.settle();
    }
    expect(h.states_()).toEqual(["blocked"]);
  });

  it("waits again when a question it took for gone shows much later", async () => {
    let shown: boolean | { draft: string } = { draft: "" };
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    h.advance(3000);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working"]);
    h.advance(60_000);
    await h.settle();
    shown = true;
    h.advance(15_000);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working", "blocked"]);
  });

  it("must not fire: a question seen stays open under another view, though answered in part", async () => {
    // An editor, the transcript, older rows scrolled into view, or a next step with words to type.
    let shown: boolean | "unclear" = true;
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    shown = "unclear";
    h.states.onAnswered(PANE);
    for (let i = 0; i < 60; i++) {
      h.states.onScreenChanged(PANE);
      h.advance(1000);
      await h.settle();
    }
    expect(h.states_()).toEqual(["blocked"]);
  });

  it("sees a question that shows for less than a second", async () => {
    let shown = false;
    const h = harness({ dialog: () => shown });
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    shown = true;
    h.states.onScreenChanged(PANE);
    h.advance(300);
    await h.settle();
    // Answered at the computer at once.
    shown = false;
    h.states.onScreenChanged(PANE);
    h.advance(1000);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["blocked", "working"]);
  });
});

describe("ClaudeHookStates: review r2", () => {
  it("an older question still open under one the screen showed gone doesn't ring again (r2 1)", async () => {
    let shown: boolean | null = true;
    const h = harness({ dialog: () => shown });
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await h.settle();
    // Two subagents ask at once; Claude shows their dialogs one after the other.
    h.advance(1000);
    const first = h.now();
    report(MAIN, "blocked", first, { event: "PermissionRequest" });
    await h.settle();
    h.advance(500);
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    expect(h.states_()).toEqual(["working", "blocked", "blocked"]);
    // The owner approves both; the first one's call goes on running, so its question stays open.
    h.advance(2000);
    shown = false;
    h.states.onScreenChanged(PANE);
    await h.settle();
    expect(h.states_()).toEqual(["working", "blocked", "blocked", "working"]);
    // The second call ends: the file shows the first question again, which the screen showed gone.
    h.advance(1000);
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest", since: first });
    await h.settle();
    h.advance(20_000);
    await h.settle();
    expect(h.states_()).toEqual(["working", "blocked", "blocked", "working"]);
    // A question asked after the screen showed none is a new one.
    h.advance(1000);
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    expect(h.states_()).toEqual(["working", "blocked", "blocked", "working", "blocked"]);
  });

  it("a pane with no terminal state goes back to unknown when Claude exits after a question closed (r2 4a)", async () => {
    let shown: boolean | null = true;
    const h = harness({ dialog: () => shown });
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await h.settle();
    h.advance(1000);
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    h.advance(2000);
    shown = false;
    h.states.onScreenChanged(PANE);
    await h.settle();
    expect(h.states_()).toEqual(["working", "blocked", "working"]);
    // Claude exits before any other hook runs: its file goes with it.
    rmSync(join(dir, `${MAIN}.state`));
    h.advance(1000);
    await h.settle();
    expect(h.states_()).toEqual(["working", "blocked", "working", "unknown"]);
  });

  it("a question closed on screen shows the turn, not Herdr's done from before it (r2 4b)", async () => {
    let shown: boolean | null = true;
    const h = harness({ dialog: () => shown });
    // Herdr called the last turn done and stays done through the new one.
    h.backend("done");
    h.advance(1000);
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await h.settle();
    h.advance(1000);
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    h.advance(2000);
    shown = false;
    h.states.onScreenChanged(PANE);
    await h.settle();
    expect(h.states_()).toEqual(["done", "working", "blocked", "working"]);
    // Herdr reporting after the question, though, is believed.
    h.advance(1000);
    h.backend("idle");
    await h.settle();
    expect(h.states_()).toEqual(["done", "working", "blocked", "working", "idle"]);
  });

  it("must not fire: Herdr rebuilding its stream mid-turn doesn't hand the pane to its stale done (r2 3a)", async () => {
    const h = harness();
    h.backend("done");
    h.advance(1000);
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await h.settle();
    expect(h.states_()).toEqual(["done", "working"]);
    // Any tab opening or closing: Herdr says every pane's conversation may have changed, and
    // names none until it settles.
    h.advance(5000);
    h.proven[PANE] = null;
    h.states.onConversationChanged(PANE);
    await h.settle();
    await h.settle();
    expect(h.states.hookState(PANE)).toBe("working");
    // Settled: proved again.
    h.proven[PANE] = MAIN;
    h.advance(2500);
    await h.settle();
    await h.settle();
    expect(h.states_()).toEqual(["done", "working"]);
    expect(h.states.hookState(PANE)).toBe("working");
  });

  it("keeps the proven session through a lookup that answers none mid-turn, for a while (r2 3b)", async () => {
    const TMUX = "tmux:%1";
    const h = harness({
      sessions: [TMUX],
      markers: { [TMUX]: { tmuxPane: "%1" } },
      proven: { [TMUX]: MAIN },
    });
    report(MAIN, "working", h.now(), { pane: "", tmux: "%1", event: "UserPromptSubmit" });
    await h.settle();
    // The registry answers a lookup that timed out (`ps` too slow) with none.
    h.proven[TMUX] = null;
    h.advance(20_000);
    await h.settle();
    await h.settle();
    expect(h.states.hookState(TMUX)).toBe("working");
    expect(h.states_()).toEqual([`${TMUX} working`]);
    // Must not fire: a pane that keeps proving none, such as Claude suspended mid-turn, stops
    // following the session in the end.
    for (let i = 0; i < 40; i++) {
      h.advance(2500);
      await h.settle();
    }
    expect(h.states.hookState(TMUX)).toBeNull();
    expect(h.states_()).toEqual([`${TMUX} working`, `${TMUX} unknown`]);
  });

  it("rings for a new question read straight after a stopped turn or another session (r2 7a)", async () => {
    const h = harness();
    const engine = new EventEngine({
      notifyMinCommandMs: 1000,
      idleQuietMs: 4000,
      idleMinActiveMs: 1500,
      now: () => h.now(),
    });
    const rings: Ring[] = [];
    engine.on("ring", (r) => rings.push(r));
    let proven = MAIN;
    const TMUX = "tmux:%1";
    const states = new ClaudeHookStates({
      dir,
      sessions: () => [TMUX],
      markers: () => ({ tmuxPane: "%1" }),
      reference: async () => ({ agent: "claude", kind: "id", value: proven, owner: "o" }),
      deliver: (e) => engine.onBackendEvent(e),
      now: () => h.now(),
      alive: () => true,
      startedAt: () => null,
      pollMs: 0,
      watch: false,
    });
    const settle = async () => {
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    const at = (session: string, state: ClaudeHookState, event: string) => {
      h.advance(1000);
      report(session, state, h.now(), { pane: "", tmux: "%1", event });
    };
    at(MAIN, "working", "UserPromptSubmit");
    await settle();
    at(MAIN, "blocked", "PermissionRequest");
    await settle();
    expect(rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
    // Esc: the turn stops. The next turn's question is read before its work ever was.
    at(MAIN, "idle", "Interrupt");
    await settle();
    at(MAIN, "blocked", "PermissionRequest");
    await settle();
    expect(rings.map((r) => r.reason)).toEqual(["agent-blocked", "agent-blocked"]);
    // Must not fire: the same question read again rings no more.
    h.advance(1000);
    await settle();
    expect(rings).toHaveLength(2);
    // Claude exits; another session in the same pane asks first thing.
    rmSync(join(dir, `${MAIN}.state`));
    h.advance(1000);
    await settle();
    expect(engine.stateOf(TMUX)).toBe("unknown");
    proven = NESTED;
    at(NESTED, "blocked", "PermissionRequest");
    await settle();
    await settle();
    expect(rings.map((r) => r.reason)).toEqual(["agent-blocked", "agent-blocked", "agent-blocked"]);
    states.stop();
  });

  it("must not fire: a dialog still drawn as Claude says it was interrupted doesn't make it wait (r2 9)", async () => {
    const h = harness();
    const engine = new EventEngine({
      notifyMinCommandMs: 1000,
      idleQuietMs: 4000,
      idleMinActiveMs: 1500,
      now: () => h.now(),
    });
    const rings: Ring[] = [];
    engine.on("ring", (r) => rings.push(r));
    // Esc lands, the hook runs, and the screen is read before Claude redraws without the dialog.
    const dialog = readFileSync(
      join(
        import.meta.dirname,
        "../../../packages/protocol/test/fixtures/prompt-screens/claude-2.1.353-bash.txt",
      ),
      "utf8",
    ).split("\n");
    let last = dialog.length - 1;
    while (last > 0 && !dialog[last]!.trim()) last--;
    const screen = {
      cursor: { x: 0, y: last },
      lines: dialog.map((t) => ({ r: t ? [{ t }] : [] })),
    };
    const watch = new DialogWatch({
      read: async () => screen as never,
      deliver: (e) => engine.onBackendEvent(e),
      now: () => h.now(),
    });
    const TMUX = "tmux:%1";
    const states = new ClaudeHookStates({
      dir,
      sessions: () => [TMUX],
      markers: () => ({ tmuxPane: "%1" }),
      reference: async () => ({ agent: "claude", kind: "id", value: MAIN, owner: "o" }),
      deliver: (e) => watch.onAgentState(e),
      now: () => h.now(),
      alive: () => true,
      startedAt: () => null,
      pollMs: 0,
      watch: false,
    });
    const settle = async () => {
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      states.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    report(MAIN, "working", h.now(), { pane: "", tmux: "%1", event: "UserPromptSubmit" });
    await settle();
    h.advance(2000);
    report(MAIN, "blocked", h.now(), { pane: "", tmux: "%1", event: "PermissionRequest" });
    await settle();
    expect(engine.stateOf(TMUX)).toBe("blocked");
    h.advance(2000);
    report(MAIN, "idle", h.now(), { pane: "", tmux: "%1", event: "Interrupt" });
    await settle();
    expect(engine.stateOf(TMUX)).toBe("finished");
    expect(rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
    states.stop();
    watch.stop();
  });

  it("must not fire: a late hook of a session the process left doesn't remove the session it runs now (r2 6a)", async () => {
    const h = harness({ proven: { [PANE]: NESTED } });
    const left = h.now() - 10_000;
    report(MAIN, "working", left, { turnAt: left });
    // /clear: the new session starts...
    report(NESTED, "idle", h.now() - 1000, { event: "SessionStart", turnAt: h.now() - 1000 });
    // ...then a background hook of the old one, started before it, lands after and writes.
    report(MAIN, "working", h.now(), { event: "PostToolUse", turnAt: left });
    await h.settle();
    expect(existsSync(join(dir, `${NESTED}.state`))).toBe(true);
    expect(existsSync(join(dir, `${MAIN}.state`))).toBe(false);
    expect(h.states.hookState(PANE)).toBe("idle");
  });

  it("names the hook's own states Claude's, whatever agent the pane ran before (r2 7b)", async () => {
    const h = harness();
    h.states.onBackendState({
      type: "agent-state",
      sessionId: PANE,
      state: "idle",
      agent: "agy",
      at: h.now(),
    });
    h.advance(1000);
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await h.settle();
    expect(h.delivered.at(-1)).toMatchObject({ state: "working", agent: "claude" });
  });

  it("must not fire: a screen with no dialog never closes a form, or another session's question (review of r2 1)", async () => {
    let shown: boolean | null = true;
    const h = harness({ dialog: () => shown });
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await h.settle();
    // A subagent's MCP form is open; another subagent's permission shows over it and is answered.
    h.advance(1000);
    const form = h.now();
    report(MAIN, "blocked", form, { event: "Notification" });
    await h.settle();
    h.advance(1000);
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    h.advance(2000);
    shown = false;
    h.states.onScreenChanged(PANE);
    await h.settle();
    // The permission's call ends: the form, which Shellbell can't read off the screen, is still up.
    h.advance(1000);
    report(MAIN, "blocked", h.now(), { event: "Notification", since: form });
    await h.settle();
    expect(h.states.hookState(PANE)).toBe("blocked");
    expect(h.states_().at(-1)).toBe("blocked");
    // Another session's question, read after this one's was shown gone, stands too.
    h.advance(1000);
    h.proven[PANE] = NESTED;
    report(NESTED, "blocked", form, { event: "PermissionRequest", pid: 101 });
    rmSync(join(dir, `${MAIN}.state`));
    h.states.onConversationChanged(PANE);
    shown = null;
    await h.settle();
    await h.settle();
    expect(h.states.hookState(PANE)).toBe("blocked");
    expect(h.states_().at(-1)).toBe("blocked");
  });

  it("must not fire: a question that rang, shown again under a newer one, doesn't ring again (review of r2 7a)", async () => {
    const h = harness();
    h.backend("blocked");
    report(MAIN, "working", h.now(), { event: "UserPromptSubmit" });
    await h.settle();
    h.advance(1000);
    const first = h.now();
    report(MAIN, "blocked", first, { event: "PermissionRequest" });
    await h.settle();
    h.advance(500);
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest" });
    await h.settle();
    expect(h.delivered.filter((e) => e.renew)).toHaveLength(1);
    // The second one's call ends first: the file shows the first again, already rung.
    h.advance(1000);
    report(MAIN, "blocked", h.now(), { event: "PermissionRequest", since: first });
    await h.settle();
    expect(h.delivered.filter((e) => e.renew)).toHaveLength(1);
  });

  it("a pane that really moved on as its conversation changed stops following the session soon (review of r2 3)", async () => {
    const h = harness();
    report(MAIN, "done", h.now(), { event: "Stop" });
    await h.settle();
    expect(h.states.hookState(PANE)).toBe("done");
    // Claude suspended to the shell as a tab opens: the first lookup, made while Herdr rebuilds
    // its stream, proves nothing; the next one, a moment later, finds no Claude.
    h.advance(3000);
    h.proven[PANE] = null;
    h.states.onConversationChanged(PANE);
    await h.settle();
    await h.settle();
    expect(h.states.hookState(PANE)).toBe("done");
    h.advance(2500);
    await h.settle();
    await h.settle();
    expect(h.states.hookState(PANE)).toBeNull();
  });
});

describe("ClaudeHookStates: idle polling and async process start", () => {
  it("asks ps asynchronously once per live process and treats unknown-yet PIDs safely", async () => {
    // Real `ps` lookup returns a Promise and does not block or report synchronously.
    const ownStart = processStartedAt(process.pid);
    expect(ownStart).toBeInstanceOf(Promise);
    const resolvedOwnStart = await ownStart;
    expect(resolvedOwnStart).not.toBeNull();
    expect(resolvedOwnStart!).toBeLessThanOrEqual(Date.now() + 1000);

    const realDelivered: AgentStateEvent[] = [];
    const realStates = new ClaudeHookStates({
      dir,
      sessions: () => [PANE],
      markers: () => ({ herdr: "w1:p1" }),
      reference: async () => ({ agent: "claude", kind: "id", value: MAIN, owner: "o" }),
      deliver: (e) => realDelivered.push(e),
      pollMs: 0,
      watch: false,
    });
    onTestFinished(() => realStates.stop());
    report(MAIN, "working", Date.now(), { pid: process.pid, event: "UserPromptSubmit" });
    realStates.refresh();
    // Not known synchronously while async `ps` is still in flight.
    expect(realStates.hookState(PANE)).toBeNull();
    await vi.waitFor(() => expect(realStates.hookState(PANE)).toBe("working"));
    expect(realDelivered.map((e) => e.state)).toEqual(["working"]);
    realStates.stop();
    rmSync(join(dir, `${MAIN}.state`), { force: true });

    // Controlled async `startedAt`: PID reuse while pending never reports a wrong state,
    // and a live process is queried once across many refreshes until it exits.
    let now = 1_000_000;
    const alive = new Set<number>([200, 300]);
    const calls = new Map<number, number>();
    const pending = new Map<number, (started: number | null) => void>();
    const delivered: AgentStateEvent[] = [];
    let provenSession = MAIN;
    const states = new ClaudeHookStates({
      dir,
      sessions: () => [PANE],
      markers: () => ({ herdr: "w1:p1" }),
      reference: async () => ({ agent: "claude", kind: "id", value: provenSession, owner: "o" }),
      deliver: (e) => delivered.push(e),
      now: () => now,
      alive: (pid) => alive.has(pid),
      startedAt: (pid) => {
        calls.set(pid, (calls.get(pid) ?? 0) + 1);
        return new Promise<number | null>((resolve) => {
          pending.set(pid, resolve);
        });
      },
      pollMs: 0,
      watch: false,
    });
    onTestFinished(() => states.stop());

    // Stale `"blocked"` file whose PID 200 was reused by another process before `ps` answers.
    report(MAIN, "blocked", now - 10_000, { pid: 200, event: "PermissionRequest" });
    states.refresh();
    states.onBackendState({ type: "agent-state", sessionId: PANE, state: "idle", at: now });
    expect(calls.get(200)).toBe(1);
    expect(states.hookState(PANE)).toBeNull();
    expect(delivered.map((e) => e.state)).toEqual(["idle"]);

    // `ps` reveals PID 200 started after the hook wrote: never delivers `"blocked"`.
    pending.get(200)!(now - 2000);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(states.hookState(PANE)).toBeNull();
    expect(delivered.map((e) => e.state)).toEqual(["idle"]);
    expect(existsSync(join(dir, `${MAIN}.state`))).toBe(false);

    // Genuine live Claude process (PID 300): queried once across minutes of refreshes and `/clear`.
    now += 1000;
    report(MAIN, "working", now, { pid: 300, event: "UserPromptSubmit" });
    states.refresh();
    expect(calls.get(300)).toBe(1);
    expect(states.hookState(PANE)).toBeNull();
    pending.get(300)!(now - 5000);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(states.hookState(PANE)).toBe("working");
    expect(delivered.map((e) => e.state)).toEqual(["idle", "working"]);

    for (let step = 0; step < 10; step++) {
      now += 25_000;
      states.refresh();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }
    now += 5000;
    provenSession = NESTED;
    rmSync(join(dir, `${MAIN}.state`), { force: true });
    report(NESTED, "done", now, { pid: 300, event: "Stop" });
    states.refresh();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    states.refresh();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(states.hookState(PANE)).toBe("done");
    expect(calls.get(300)).toBe(1);

    // Once PID 300 exits and is later recycled by another process, `ps` is asked again.
    alive.delete(300);
    states.refresh();
    now += 5000;
    report(NESTED, "blocked", now - 4000, { pid: 300, event: "PermissionRequest" });
    alive.add(300);
    states.refresh();
    expect(calls.get(300)).toBe(2);
    expect(states.hookState(PANE)).toBeNull();
    pending.get(300)!(now);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(states.hookState(PANE)).toBeNull();
  });

  it("notices within a second that a watched Claude process was killed", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let alive = true;
    const states = new ClaudeHookStates({
      dir,
      sessions: () => [PANE],
      markers: () => ({ herdr: "w1:p1" }),
      reference: async () => ({ agent: "claude", kind: "id", value: MAIN, owner: "o" }),
      deliver: () => {},
      alive: () => alive,
      startedAt: () => Date.now() - 10_000,
    });
    onTestFinished(() => states.stop());
    report(MAIN, "working", Date.now(), { event: "UserPromptSubmit" });
    states.start();
    // The folder is real and the clock is not, so a late notice of the report above would count as a read.
    const { folder } = states as unknown as { folder: { watcher: FSWatcher | null } };
    folder.watcher!.removeAllListeners("change");
    await vi.advanceTimersByTimeAsync(2000);
    expect(states.hookState(PANE)).toBe("working");
    const reads = vi.spyOn(states as unknown as { load: () => unknown }, "load");
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads).not.toHaveBeenCalled();
    alive = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toHaveBeenCalled();
  });

  it("picks up a missed watcher event on the slow poll, keeps exact grace timers, and falls back to 1 s on watcher error", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const procStartedAt = Date.now() - 10_000;
    const delivered: AgentStateEvent[] = [];
    const states = new ClaudeHookStates({
      dir,
      sessions: () => [PANE],
      markers: () => ({ herdr: "w1:p1" }),
      reference: async () => ({ agent: "claude", kind: "id", value: MAIN, owner: "o" }),
      deliver: (e) => delivered.push(e),
      alive: () => true,
      startedAt: () => procStartedAt,
    });
    onTestFinished(() => states.stop());
    states.start();

    const folder = (states as unknown as { folder: { watcher: FSWatcher | null } }).folder;
    expect(folder.watcher).not.toBeNull();
    // Drop OS change notifications while keeping the watcher open and healthy.
    folder.watcher!.removeAllListeners("change");

    report(MAIN, "working", Date.now(), { event: "UserPromptSubmit" });
    await vi.advanceTimersByTimeAsync(14_000);
    expect(states.hookState(PANE)).toBeNull();
    expect(delivered).toEqual([]);

    // The 15 s slow poll catches the missed watcher event.
    await vi.advanceTimersByTimeAsync(1000);
    expect(states.hookState(PANE)).toBe("working");
    expect(delivered.map((e) => e.state)).toEqual(["working"]);

    // Grace deadline (3 s from hook.time) fires on its own exact timer before the next 15 s poll.
    report(MAIN, "working", Date.now(), { event: "PostToolUse" });
    states.refresh();
    folder.watcher!.removeAllListeners("change");
    await vi.advanceTimersByTimeAsync(500);
    states.onBackendState({ type: "agent-state", sessionId: PANE, state: "idle", at: Date.now() });
    await vi.advanceTimersByTimeAsync(2499);
    expect(delivered.map((e) => e.state)).toEqual(["working"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(delivered.map((e) => e.state)).toEqual(["working", "idle"]);

    // If the folder is removed and the watcher errors, polling drops back to 1 s.
    const oldWatcher = folder.watcher!;
    rmSync(dir, { recursive: true, force: true });
    oldWatcher.emit("error", new Error("watcher failed"));
    expect(folder.watcher).toBeNull();
    mkdirSync(dir);
    // Suppress re-watching briefly by checking the very first 1 s recovery poll reads the new folder.
    report(MAIN, "done", Date.now(), { event: "Stop" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(states.hookState(PANE)).toBe("done");
    expect(folder.watcher).not.toBeNull();
  });
});

it("speaks for a pane as soon as it is listed, when its hook wrote first", async () => {
  let now = 1_000_000;
  let listed: string[] = [];
  const delivered: AgentStateEvent[] = [];
  const states = new ClaudeHookStates({
    dir,
    sessions: () => listed,
    markers: (id) => ({ herdr: MARKERS[id]! }),
    reference: async () => ({ agent: "claude", kind: "id", value: MAIN, owner: "o" }),
    deliver: (e) => delivered.push(e),
    now: () => now,
    alive: () => true,
    startedAt: async () => 1,
    pollMs: 0,
    watch: false,
  });
  onTestFinished(() => states.stop());
  report(MAIN, "working", now, { event: "UserPromptSubmit" });
  states.refresh();
  expect(delivered).toEqual([]);
  now += 100;
  listed = [PANE];
  states.settle();
  await vi.waitFor(() => expect(delivered.map((e) => e.state)).toEqual(["working"]));
  states.settle();
  expect(delivered).toHaveLength(1);
});

it("looks again now and then at a process whose ID another may have taken", async () => {
  let now = 1_000_000;
  let started = 1;
  const startedAt = vi.fn(async () => started);
  const states = new ClaudeHookStates({
    dir,
    sessions: () => [PANE],
    markers: () => ({ herdr: "w1:p1" }),
    reference: async () => ({ agent: "claude", kind: "id", value: MAIN, owner: "o" }),
    deliver: () => {},
    now: () => now,
    alive: () => true,
    startedAt,
    pollMs: 0,
    watch: false,
  });
  onTestFinished(() => states.stop());
  report(MAIN, "working", now, { event: "UserPromptSubmit" });
  states.refresh();
  await vi.waitFor(() => expect(states.hookState(PANE)).toBe("working"));
  started = now + 60_000;
  now += 4 * 60_000;
  states.refresh();
  expect(startedAt).toHaveBeenCalledOnce();
  now += 60_000;
  states.refresh();
  // The last answer stands while it looks.
  expect(states.hookState(PANE)).toBe("working");
  await vi.waitFor(() => expect(existsSync(join(dir, `${MAIN}.state`))).toBe(false));
  expect(states.hookState(PANE)).toBeNull();
  expect(startedAt).toHaveBeenCalledTimes(2);
});

it("clears a report left by a pane that is gone, though its process ID is in use", async () => {
  const states = new ClaudeHookStates({
    dir,
    sessions: () => [],
    markers: () => undefined,
    reference: async () => null,
    deliver: () => {},
    alive: () => true,
    startedAt: async () => Date.now(),
    pollMs: 0,
    watch: false,
  });
  onTestFinished(() => states.stop());
  report(MAIN, "blocked", Date.now() - 60_000, { event: "PermissionRequest" });
  states.refresh();
  await vi.waitFor(() => expect(existsSync(join(dir, `${MAIN}.state`))).toBe(false));
});

it("clears a closed pane's report once another process took its ID", async () => {
  let now = 1_000_000;
  let listed = [PANE];
  let started = 1;
  const states = new ClaudeHookStates({
    dir,
    sessions: () => listed,
    markers: () => ({ herdr: "w1:p1" }),
    reference: async () => null,
    deliver: () => {},
    now: () => now,
    alive: () => true,
    startedAt: async () => started,
    pollMs: 0,
    watch: false,
  });
  onTestFinished(() => states.stop());
  report(MAIN, "working", now, { event: "UserPromptSubmit" });
  states.refresh();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  listed = [];
  states.forget(PANE);
  started = now + 60_000;
  now += 6 * 60_000;
  states.refresh();
  await vi.waitFor(() => expect(existsSync(join(dir, `${MAIN}.state`))).toBe(false));
});
