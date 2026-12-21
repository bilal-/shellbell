import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGY_HOOK_FORMAT } from "../src/agy-hook.js";
import {
  type AgyHookRecord,
  AgyHookStates,
  agyHookVerdict,
  parseAgyHookRecord,
} from "../src/agy-hook-state.js";
import type { AgentState, BackendEvent } from "../src/backends/types.js";
import type { ConversationReference } from "../src/conversation/reference.js";
import { DialogWatch } from "../src/dialog-watch.js";
import { EventEngine, type Ring } from "../src/events.js";

type AgentStateEvent = Extract<BackendEvent, { type: "agent-state" }>;

const MAIN = "0b6f1c2e-3d4a-4b5c-8d9e-0f1a2b3c4d5e";
const SUB = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const SUB2 = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const OTHER = "7e6d5c4b-3a29-4180-9f8e-7d6c5b4a3928";
const PANE = "herdr:term_a";
const OTHER_PANE = "herdr:term_b";
const MARKERS: Record<string, string> = { [PANE]: "w1:p1", [OTHER_PANE]: "w1:p2" };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-agy-state-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Writes a conversation's file as the hook would, at a given time in milliseconds. */
function report(
  conversation: string,
  event: "PreInvocation" | "Stop",
  at: number,
  { root = MAIN, idle = false, pane = "w1:p1", pid = 100 } = {},
) {
  const path = join(dir, `${conversation}.state`);
  writeFileSync(
    path,
    `${AGY_HOOK_FORMAT}\nroot=${root}\nevent=${event}\nidle=${idle ? 1 : 0}\npid=${pid}\ntmux_pane=\niterm=\nherdr_pane=${pane}\n`,
  );
  utimesSync(path, at / 1000, at / 1000);
}

const record = (
  conversation: string,
  event: "PreInvocation" | "Stop",
  time: number,
  idle = false,
  root = MAIN,
): AgyHookRecord => ({
  conversation,
  root,
  event,
  idle,
  pid: 1,
  time,
  tmuxPane: "",
  iterm: "",
  herdr: "",
});

function harness(
  o: {
    proven?: Record<string, string | null>;
    alive?: (pid: number) => boolean;
    terminal?: boolean;
  } = {},
) {
  let now = 1_000_000;
  const delivered: AgentStateEvent[] = [];
  const changed: string[] = [];
  const proven: Record<string, string | null> = { [PANE]: MAIN, [OTHER_PANE]: null, ...o.proven };
  let proofs = 0;
  let hang = false;
  let fail = false;
  const states = new AgyHookStates({
    dir,
    sessions: () => [PANE, OTHER_PANE],
    markers: (id) => (MARKERS[id] ? { herdr: MARKERS[id] } : undefined),
    reference: async (id): Promise<ConversationReference | null> => {
      proofs++;
      if (hang) return new Promise(() => {});
      if (fail) throw new Error("lookup failed");
      const session = proven[id];
      return session ? { agent: "agy", kind: "id", value: session, owner: "o" } : null;
    },
    changed: (id) => changed.push(id),
    deliver: (e) => delivered.push(e),
    now: () => now,
    alive: o.alive ?? (() => true),
    pollMs: 0,
    watch: false,
  });
  const backend = (state: AgentState, sessionId = PANE) =>
    states.onBackendState({ type: "agent-state", sessionId, state, agent: "agy", at: now });
  const settle = async () => {
    states.refresh();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    states.refresh();
  };
  return {
    states,
    delivered,
    changed,
    proven,
    backend,
    settle,
    proofs: () => proofs,
    /** From now on, proving a pane never finishes. */
    hang: () => {
      hang = true;
    },
    /** From now on, proving a pane fails. */
    fail: () => {
      fail = true;
    },
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

describe("parseAgyHookRecord", () => {
  it("reads the hook's own file and refuses anything else", () => {
    const text = `${AGY_HOOK_FORMAT}\nroot=${MAIN.toUpperCase()}\nevent=Stop\nidle=1\npid=42\ntmux_pane=%3\niterm=w0t1p0:ABCD-EF\nherdr_pane=w1:p1\n`;
    expect(parseAgyHookRecord(`${SUB.toUpperCase()}.state`, text, 5)).toEqual({
      conversation: SUB,
      root: MAIN,
      event: "Stop",
      idle: true,
      pid: 42,
      time: 5,
      tmuxPane: "%3",
      iterm: "abcd-ef",
      herdr: "w1:p1",
    });
    // A fully idle mark on anything but a Stop means nothing.
    expect(
      parseAgyHookRecord(`${SUB}.state`, text.replace("event=Stop", "event=PreInvocation"), 5)
        ?.idle,
    ).toBe(false);
    expect(parseAgyHookRecord("x.state", text, 5)).toBeNull();
    expect(
      parseAgyHookRecord(`${SUB}.state`, text.replace(AGY_HOOK_FORMAT, "other"), 5),
    ).toBeNull();
    expect(
      parseAgyHookRecord(`${SUB}.state`, text.replace("event=Stop", "event=Pre"), 5),
    ).toBeNull();
    expect(parseAgyHookRecord(`${SUB}.state`, text.replace("pid=42", "pid=x"), 5)).toBeNull();
    // An orphaned hook's parent: it names no Antigravity, and would never look exited.
    expect(parseAgyHookRecord(`${SUB}.state`, text.replace("pid=42", "pid=1"), 5)).toBeNull();
  });
});

describe("agyHookVerdict", () => {
  it("must not fire: the main loop's Stop while a subagent still runs is busy", () => {
    expect(
      agyHookVerdict([record(SUB, "PreInvocation", 10), record(MAIN, "Stop", 20, false)]),
    ).toBe("busy");
  });

  it("must not fire: a subagent's fully idle Stop doesn't idle a main loop still at work", () => {
    expect(agyHookVerdict([record(MAIN, "PreInvocation", 10), record(SUB, "Stop", 20, true)])).toBe(
      "busy",
    );
  });

  it("is idle once all stopped and the newest Stop says fully idle", () => {
    expect(
      agyHookVerdict([
        record(SUB, "Stop", 10, true),
        record(SUB2, "Stop", 12, false),
        record(MAIN, "Stop", 20, true),
      ]),
    ).toBe("idle");
    // Antigravity's main Stop says fully idle: a subagent interrupted with an earlier turn,
    // which never reported its end, doesn't hold it busy.
    expect(agyHookVerdict([record(SUB, "PreInvocation", 10), record(MAIN, "Stop", 20, true)])).toBe(
      "idle",
    );
  });

  it("leaves it to the screen when all stopped but the newest Stop isn't fully idle", () => {
    // Seen live: the subagent's fully idle Stop 90 ms before the main's, which said not idle.
    expect(agyHookVerdict([record(SUB, "Stop", 10, true), record(MAIN, "Stop", 20, false)])).toBe(
      "unknown",
    );
    expect(agyHookVerdict([])).toBe("unknown");
  });

  it("must not fire: a subagent's fully idle Stop never idles the turn by itself", () => {
    // The main loop parked (not fully idle) waiting on its subagent, which then stops fully
    // idle: the main loop may still wake to use its result, so the screen decides.
    expect(agyHookVerdict([record(MAIN, "Stop", 10, false), record(SUB, "Stop", 20, true)])).toBe(
      "unknown",
    );
  });

  it("must not fire: a subagent left over from a finished turn doesn't hold a later one busy", () => {
    // The main conversation's file said fully idle at 10, and has since been written again.
    expect(
      agyHookVerdict([record(SUB, "PreInvocation", 5), record(MAIN, "Stop", 30, false)], 10),
    ).toBe("unknown");
    expect(agyHookVerdict([record(SUB, "PreInvocation", 5), record(MAIN, "Stop", 30, false)])).toBe(
      "busy",
    );
  });

  it("must not fire: never idle without the main conversation's own file, or on a tie", () => {
    // Only a subagent's file (the main's was never written, or was removed): the turn wasn't seen.
    expect(agyHookVerdict([record(SUB, "Stop", 20, true)])).toBe("unknown");
    // A subagent starting in the same millisecond as the main's fully idle Stop: still at work.
    expect(agyHookVerdict([record(MAIN, "Stop", 20, true), record(SUB, "PreInvocation", 20)])).toBe(
      "busy",
    );
    expect(agyHookVerdict([record(SUB, "PreInvocation", 20), record(MAIN, "Stop", 20, true)])).toBe(
      "busy",
    );
  });
});

describe("AgyHookStates", () => {
  it("says nothing while no hook has reported, and never re-delivers the terminal's states", async () => {
    const h = harness();
    h.backend("idle");
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
    expect(h.delivered).toEqual([]);
    expect(h.changed).toEqual([]);
  });

  it("keeps a turn busy through the main loop's early Stop until it is really done", async () => {
    const h = harness();
    h.backend("working");
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    // The main loop stops (not fully idle) while its subagent works on; Herdr calls it idle.
    h.advance(1000);
    report(SUB, "PreInvocation", h.now() - 500, { root: MAIN });
    report(MAIN, "Stop", h.now());
    h.backend("idle");
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.advance(1500);
    report(SUB, "PreInvocation", h.now(), { root: MAIN });
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    // The subagent finishes, the main loop wakes, answers and stops fully idle.
    h.advance(1000);
    report(SUB, "Stop", h.now(), { root: MAIN, idle: true });
    report(MAIN, "PreInvocation", h.now() + 50);
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.advance(2000);
    report(MAIN, "Stop", h.now(), { idle: true });
    await h.settle();
    expect(h.states.busy(PANE)).toBe(false);
    expect(h.changed).toEqual([PANE, PANE]);
  });

  it("must not fire: a stale or dead hook falls back to the screen", async () => {
    let alive = true;
    const h = harness({ alive: () => alive });
    report(MAIN, "PreInvocation", h.now());
    h.backend("working");
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    // A minute without a hook event: its word on work no longer stands, the screen decides.
    h.advance(60_000);
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
    // A finished turn stands while Antigravity runs, but not past its process.
    report(MAIN, "Stop", h.now(), { idle: true });
    await h.settle();
    expect(h.states.busy(PANE)).toBe(false);
    alive = false;
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
    // The dead process's file is cleaned up.
    expect(existsSync(join(dir, `${MAIN}.state`))).toBe(false);
  });

  it("must not fire: a later Stop doesn't renew work that started too long ago", async () => {
    const h = harness();
    // A subagent interrupted with Esc never reports its end.
    report(SUB, "PreInvocation", h.now());
    h.advance(50_000);
    report(MAIN, "Stop", h.now(), { idle: false });
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.advance(10_000);
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
  });

  it("must not fire: a subagent interrupted in a finished turn doesn't hold the next one busy", async () => {
    const h = harness();
    report(SUB, "PreInvocation", h.now());
    h.advance(1000);
    report(MAIN, "Stop", h.now(), { idle: true });
    await h.settle();
    expect(h.states.busy(PANE)).toBe(false);
    // The next turn ends with the main loop not fully idle (say, a command still running).
    h.advance(1000);
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.advance(1000);
    report(MAIN, "Stop", h.now(), { idle: false });
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
  });

  it("believes a terminal that reports it stopped after an Esc, which runs no hook", async () => {
    const h = harness();
    report(MAIN, "PreInvocation", h.now());
    h.backend("working");
    await h.settle();
    h.advance(1000);
    h.backend("idle");
    expect(h.states.busy(PANE)).toBe(true);
    // Measured from the terminal's report, not the hook's last word.
    h.advance(2500);
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.advance(500);
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
    // The next turn's hook takes over again.
    h.advance(1000);
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
  });

  it("must not fire: a turn the terminal saw start after the hook's last Stop isn't finished", async () => {
    const h = harness();
    report(MAIN, "Stop", h.now(), { idle: true });
    h.backend("idle");
    await h.settle();
    expect(h.states.busy(PANE)).toBe(false);
    // The next turn ran no hook the service saw: the screen decides.
    h.advance(1000);
    h.backend("working");
    h.advance(1000);
    h.backend("idle");
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
  });

  it("must not fire: a proof that can't be made again stops counting", async () => {
    const h = harness();
    report(MAIN, "PreInvocation", h.now());
    h.backend("working");
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.hang();
    h.advance(31_000);
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.advance(5_000);
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
    expect(h.proofs()).toBe(2);
  });

  it("must not fire: another conversation in the same pane doesn't change it", async () => {
    const h = harness();
    // A nested `agy -p` run from the pane inherits its markers, with its own root.
    report(OTHER, "PreInvocation", h.now(), { root: OTHER, pid: 200 });
    h.backend("idle");
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
    // The pane's own conversation finished: its word stands over the nested one's.
    report(MAIN, "Stop", h.now() - 100, { idle: true });
    await h.settle();
    await h.settle();
    expect(h.states.busy(PANE)).toBe(false);
    // Nor does a hook naming another pane.
    report(SUB, "PreInvocation", h.now(), { pane: "w1:p2" });
    await h.settle();
    expect(h.states.busy(OTHER_PANE)).toBeNull();
  });

  it("must not fire: a pane that no longer runs the conversation loses its hook", async () => {
    const h = harness();
    report(MAIN, "Stop", h.now(), { idle: true });
    h.backend("idle");
    await h.settle();
    expect(h.states.busy(PANE)).toBe(false);
    expect(h.proofs()).toBe(1);
    // The owner quit to the shell, or switched conversation: the next proof finds no MAIN.
    h.proven[PANE] = null;
    h.advance(30_000);
    await h.settle();
    await h.settle();
    expect(h.proofs()).toBe(2);
    expect(h.states.busy(PANE)).toBeNull();
  });

  it("must not fire: a lookup that fails mid-turn keeps the proven conversation until it expires", async () => {
    const h = harness();
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    await h.settle();
    expect(h.delivered.map((e) => e.state)).toEqual(["done"]);
    expect(h.states.busy(PANE)).toBe(true);
    // The next proof fails: the pane keeps what it last proved, so no "unknown" mid-turn.
    h.fail();
    h.advance(31_000);
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    expect(h.delivered.map((e) => e.state)).toEqual(["done"]);
    // Failing for longer than a proof lasts still stops it counting.
    h.advance(5_000);
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
  });

  it("a pane with no terminal state of its own is made done, and unknown when the hook goes", async () => {
    let alive = true;
    const h = harness({ alive: () => alive });
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    await h.settle();
    expect(h.delivered.map((e) => e.state)).toEqual(["done"]);
    expect(h.states.busy(PANE)).toBe(true);
    alive = false;
    await h.settle();
    expect(h.delivered.map((e) => e.state)).toEqual(["done", "unknown"]);
  });

  it("ignores files it didn't write and a folder that isn't there", async () => {
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, `${MAIN}.state`), "something else\nevent=Stop\npid=1\n");
    writeFileSync(join(dir, "notes.txt"), "x");
    const h = harness();
    h.backend("idle");
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
    rmSync(dir, { recursive: true });
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
    mkdirSync(dir);
  });
});

describe("with the dialog watch and the event engine", () => {
  it("stays working through Herdr's early stop while a subagent runs, and rings once at the end", async () => {
    let now = 1_000_000;
    let clock = 0;
    const engine = new EventEngine({
      notifyMinCommandMs: 1000,
      idleQuietMs: 4000,
      idleMinActiveMs: 1500,
      now: () => clock,
    });
    const rings: Ring[] = [];
    engine.on("ring", (r) => rings.push(r));
    // An input box with nothing drawn around it: the screen alone would call it idle.
    const composer = { cursor: { x: 0, y: 0 }, lines: [{ r: [{ t: "> " }] }] };
    let states: AgyHookStates | null = null;
    const watch = new DialogWatch({
      read: async () => composer as never,
      deliver: (e) => engine.onBackendEvent(e),
      now: () => clock,
      gapMs: 0,
      busyPollMs: 1,
      hookBusy: (id) => states?.busy(id) ?? null,
    });
    states = new AgyHookStates({
      dir,
      sessions: () => [PANE],
      markers: () => ({ herdr: "w1:p1" }),
      reference: async () => ({ agent: "agy", kind: "id", value: MAIN, owner: "o" }),
      changed: (id) => watch.onHookChanged(id),
      deliver: (e) => watch.onAgentState(e),
      now: () => now,
      alive: () => true,
      pollMs: 0,
      watch: false,
    });
    const settle = async () => {
      states!.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 5));
      states!.refresh();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const terminal = (state: AgentState) => {
      const event: AgentStateEvent = { type: "agent-state", sessionId: PANE, state, at: clock };
      states!.onBackendState(event);
      watch.onAgentState(event);
    };
    terminal("idle");
    await settle();
    report(MAIN, "PreInvocation", now);
    terminal("working");
    await settle();
    expect(engine.stateOf(PANE)).toBe("running");
    // The main loop stops early; Herdr calls the pane done while the subagent still works.
    clock = 10_000;
    now += 10_000;
    report(SUB, "PreInvocation", now - 200);
    report(MAIN, "Stop", now);
    terminal("done");
    await settle();
    expect(engine.stateOf(PANE)).toBe("running");
    clock = 20_000;
    now += 10_000;
    report(SUB, "Stop", now, { idle: true });
    report(MAIN, "PreInvocation", now + 10);
    await settle();
    expect(engine.stateOf(PANE)).toBe("running");
    expect(rings).toEqual([]);
    clock = 30_000;
    now += 10_000;
    report(MAIN, "Stop", now, { idle: true });
    await settle();
    expect(engine.stateOf(PANE)).toBe("finished");
    expect(rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    states.stop();
    watch.stop();
  });
});
