import {
  existsSync,
  type FSWatcher,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AGY_HOOK_FORMAT } from "../src/agy-hook.js";
import {
  AGY_BUSY_MS,
  AGY_PENDING_MS,
  AGY_QUIET_MS,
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

/** The main conversations' finished-turn counts, carried from file to file as the hook does. */
let counts = new Map<string, { done: number; doneAt: number }>();
beforeEach(() => {
  counts = new Map();
});

/** Writes a conversation's file as the hook would, at a given time in milliseconds. */
function report(
  conversation: string,
  event: "PreInvocation" | "Stop",
  at: number,
  { root = MAIN, idle = false, pane = "w1:p1", pid = 100 } = {},
) {
  const path = join(dir, `${conversation}.state`);
  const count = { done: 0, doneAt: 0, ...counts.get(conversation) };
  if (conversation === root && event === "Stop" && idle) {
    count.done++;
    count.doneAt = at;
  }
  if (conversation === root) counts.set(conversation, count);
  else count.done = count.doneAt = 0;
  writeFileSync(
    path,
    `${AGY_HOOK_FORMAT}\nroot=${root}\nevent=${event}\nidle=${idle ? 1 : 0}\npid=${pid}\ntmux_pane=\niterm=\nherdr_pane=${pane}\ndone=${count.done}\ndone_at=${count.doneAt}\n`,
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
  done: 0,
  doneAt: 0,
});

function harness(
  o: {
    proven?: Record<string, string | null>;
    alive?: (pid: number) => boolean;
    terminal?: boolean;
    sessions?: () => string[];
  } = {},
) {
  let now = 1_000_000;
  const delivered: AgentStateEvent[] = [];
  const changed: string[] = [];
  const proven: Record<string, string | null> = { [PANE]: MAIN, [OTHER_PANE]: null, ...o.proven };
  let proofs = 0;
  let hang = false;
  let fail = false;
  let holding = false;
  const held: (() => void)[] = [];
  const states = new AgyHookStates({
    dir,
    sessions: () => o.sessions?.() ?? [PANE, OTHER_PANE],
    markers: (id) => (MARKERS[id] ? { herdr: MARKERS[id] } : undefined),
    reference: async (id): Promise<ConversationReference | null> => {
      proofs++;
      if (hang) return new Promise(() => {});
      if (fail) throw new Error("lookup failed");
      // What the process showed as the lookup began.
      const session = proven[id];
      if (holding) await new Promise<void>((resolve) => held.push(resolve));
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
    /** From now on, a lookup answers only once `release` is called. */
    hold: () => {
      holding = true;
    },
    /** Lets the lookups held so far answer, and later ones answer at once. */
    release: () => {
      holding = false;
      for (const resolve of held.splice(0)) resolve();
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
      done: 0,
      doneAt: 0,
    });
    expect(parseAgyHookRecord(`${MAIN}.state`, `${text}done=3\ndone_at=1234\n`, 5)).toMatchObject({
      done: 3,
      doneAt: 1234,
    });
    expect(parseAgyHookRecord(`${MAIN}.state`, `${text}done=-1\ndone_at=x\n`, 5)).toMatchObject({
      done: 0,
      doneAt: 0,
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
  const PENDING = AGY_PENDING_MS;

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

  it("is idle once every conversation stopped fully idle, the main's Stop the newest", () => {
    expect(
      agyHookVerdict([
        record(SUB, "Stop", 10, true),
        record(SUB2, "Stop", 12, true),
        record(MAIN, "Stop", 20, true),
      ]),
    ).toBe("idle");
    // Antigravity's main Stop says fully idle: a subagent interrupted with an earlier turn,
    // which never reported its end, doesn't hold it busy.
    expect(agyHookVerdict([record(SUB, "PreInvocation", 10), record(MAIN, "Stop", 20, true)])).toBe(
      "idle",
    );
  });

  it("is busy while all stopped but one said work is still pending, for a while", () => {
    // Seen live with two subagents: each one's command still runs in the background, and the
    // main loop waits on them; every one resumed later.
    const records = [
      record(MAIN, "Stop", 9_100, false),
      record(SUB2, "Stop", 22_800, false),
      record(SUB, "Stop", 24_800, false),
    ];
    expect(agyHookVerdict(records)).toBe("busy");
    expect(agyHookVerdict(records, { now: 24_800 + PENDING - 1 })).toBe("busy");
    // Mixed: one subagent stopped fully idle, the main loop and the other still pending.
    expect(
      agyHookVerdict([
        record(SUB, "Stop", 24_800, false),
        record(SUB2, "Stop", 33_000, true),
        record(MAIN, "Stop", 33_000, false),
      ]),
    ).toBe("busy");
  });

  it("must not fire: a pending Stop older than the window leaves it to the screen", () => {
    // Seen live: the subagent's fully idle Stop 90 ms before the main's, which said not idle
    // though nothing ran after it.
    const records = [record(SUB, "Stop", 10, true), record(MAIN, "Stop", 100, false)];
    expect(agyHookVerdict(records)).toBe("busy");
    expect(agyHookVerdict(records, { now: 100 + PENDING - 1 })).toBe("busy");
    expect(agyHookVerdict(records, { now: 100 + PENDING })).toBe("unknown");
    // However many conversations said so, none holds it past its own window.
    expect(
      agyHookVerdict(
        [
          record(SUB, "Stop", 50, false),
          record(SUB2, "Stop", 80, false),
          record(MAIN, "Stop", 100),
        ],
        { now: 100 + PENDING },
      ),
    ).toBe("unknown");
    expect(agyHookVerdict([])).toBe("unknown");
  });

  it("must not fire: a subagent's fully idle Stop never idles the turn by itself at once", () => {
    // The main loop parked (not fully idle) waiting on its subagent, which then stops fully
    // idle: the main loop may still wake to use its result, so only a quiet spell after it
    // ends the turn (the main loop judged itself while its last subagent was still closing).
    const records = [record(MAIN, "Stop", 10, false), record(SUB, "Stop", 20, true)];
    expect(agyHookVerdict(records)).toBe("busy");
    expect(agyHookVerdict(records, { now: 20 + AGY_QUIET_MS - 1 })).toBe("busy");
    expect(agyHookVerdict(records, { now: 20 + AGY_QUIET_MS })).toBe("idle");
    // The main loop woke within the quiet spell: busy again.
    const woke = [...records, record(MAIN, "PreInvocation", 20 + AGY_QUIET_MS - 1)].slice(1);
    expect(agyHookVerdict(woke, { now: 20 + AGY_QUIET_MS })).toBe("busy");
    // A subagent whose last Stop still says work is pending keeps it pending.
    const pending = [...records, record(SUB2, "Stop", 15, false)];
    expect(agyHookVerdict(pending, { now: 20 + AGY_QUIET_MS })).toBe("busy");
    expect(agyHookVerdict(pending, { now: 15 + PENDING })).toBe("unknown");
    // Every subagent stopped fully idle, but before the main loop's own Stop: not this rule.
    const before = [record(MAIN, "Stop", 30, false), record(SUB, "Stop", 20, true)];
    expect(agyHookVerdict(before, { now: 30 + AGY_QUIET_MS })).toBe("busy");
    // Even when the main loop's own last Stop said fully idle, before the subagent's.
    const later = [record(MAIN, "Stop", 10, true), record(SUB, "Stop", 20, true)];
    expect(agyHookVerdict(later)).toBe("unknown");
    expect(agyHookVerdict(later, { now: 10_000_000 })).toBe("unknown");
  });

  it("must not fire: a subagent starting after the main's fully idle Stop is busy", () => {
    expect(agyHookVerdict([record(MAIN, "Stop", 20, true), record(SUB, "PreInvocation", 25)])).toBe(
      "busy",
    );
    // Once that start is stale, still never idle: the subagent never said it was done.
    expect(
      agyHookVerdict([record(MAIN, "Stop", 20, true), record(SUB, "PreInvocation", 25)], {
        now: 25 + AGY_BUSY_MS,
      }),
    ).toBe("unknown");
  });

  it("a subagent left from a cancelled turn doesn't hold the quiet end back, but leaves it to the screen", () => {
    // Turn 1's subagent was cancelled with Esc: its start never had a Stop.
    const records = [
      record(SUB2, "PreInvocation", 10_000),
      record(MAIN, "Stop", 320_000, false),
      record(SUB, "Stop", 321_000, true),
    ];
    expect(agyHookVerdict(records, { now: 321_000 + AGY_QUIET_MS - 1 })).toBe("busy");
    // Its start lapsed long ago, so it may be a cancelled one or one still at work unseen: the
    // screen, which shows a running subagent in its tray, decides.
    expect(agyHookVerdict(records, { now: 321_000 + AGY_QUIET_MS })).toBe("unknown");
    // A start still within its window holds it busy.
    const live = [...records.slice(1), record(SUB2, "PreInvocation", 300_000)];
    expect(agyHookVerdict(live, { now: 321_000 + AGY_QUIET_MS })).toBe("busy");
  });

  it("the quiet spell stays busy though the main loop's pending Stop has run out", () => {
    // The main loop waited on its subagent longer than a pending Stop stands.
    const records = [record(MAIN, "Stop", 3000, false), record(SUB, "Stop", 50_000, true)];
    expect(agyHookVerdict(records, { now: 50_025 })).toBe("busy");
    expect(agyHookVerdict(records, { now: 50_000 + AGY_QUIET_MS })).toBe("idle");
  });

  it("must not fire: a subagent left over from a finished turn doesn't hold a later one busy", () => {
    // The main conversation's file said fully idle at 10, and has since been written again.
    const records = [record(SUB, "PreInvocation", 5), record(MAIN, "Stop", 30, false)];
    const late = { now: 30 + PENDING, busyMs: 10 * PENDING };
    expect(agyHookVerdict(records, { ...late, done: 10 })).toBe("unknown");
    expect(agyHookVerdict(records, late)).toBe("busy");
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
    // Or stopping with work pending.
    expect(agyHookVerdict([record(SUB, "Stop", 20, false), record(MAIN, "Stop", 20, true)])).toBe(
      "busy",
    );
    expect(
      agyHookVerdict([record(SUB, "Stop", 20, true), record(MAIN, "Stop", 20, true)], {
        now: 10_000_000,
      }),
    ).toBe("idle");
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

  it("must not fire: past a few hundred files, only finished subagents' files go", async () => {
    const h = harness();
    // This pane's main loop waits on a subagent waiting on a command.
    report(MAIN, "PreInvocation", h.now() - 2000);
    report(SUB, "PreInvocation", h.now() - 1500);
    report(SUB, "Stop", h.now() - 1000);
    report(MAIN, "Stop", h.now() - 900);
    // Another pane's Antigravity finished many subagents since.
    for (let i = 0; i < 300; i++)
      report(
        `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`,
        "Stop",
        h.now() - 800 + i,
        {
          root: OTHER,
          idle: true,
          pane: "w1:p2",
          pid: 200,
        },
      );
    report(OTHER, "Stop", h.now(), { root: OTHER, idle: true, pane: "w1:p2", pid: 200 });
    await h.settle();
    for (const conversation of [MAIN, SUB, OTHER])
      expect(existsSync(join(dir, `${conversation}.state`))).toBe(true);
    // The oldest finished subagents' files went.
    expect(readdirSync(dir).length).toBeLessThan(300);
    expect(h.states.busy(PANE)).toBe(true);
  });

  it("past a few hundred files, subagents' pending Stops whose window ran out go too", async () => {
    const h = harness();
    report(MAIN, "PreInvocation", h.now() - 2000);
    report(SUB, "Stop", h.now() - 1000);
    // Another Antigravity, still running, left many subagents saying work was pending long ago.
    for (let i = 0; i < 300; i++)
      report(
        `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`,
        "Stop",
        h.now() - 600_000 + i,
        {
          root: OTHER,
          pane: "w1:p2",
          pid: 200,
        },
      );
    await h.settle();
    expect(readdirSync(dir).length).toBeLessThan(300);
    for (const conversation of [MAIN, SUB])
      expect(existsSync(join(dir, `${conversation}.state`))).toBe(true);
  });

  it("must not fire: a Stop that says work is pending holds it busy no longer than its window", async () => {
    const h = harness();
    // A subagent interrupted with Esc never reports its end.
    report(SUB, "PreInvocation", h.now());
    h.advance(50_000);
    report(MAIN, "Stop", h.now(), { idle: false });
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    // The subagent's start is stale; the main loop's pending Stop still stands, but only for
    // its own window, which no later Stop of its own renews without a start in between.
    h.advance(10_000);
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.advance(AGY_PENDING_MS - 10_001);
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.advance(1);
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
  });

  it("must not fire: Herdr's idle that just follows the main loop's pending Stop isn't an Esc", async () => {
    const h = harness();
    report(MAIN, "PreInvocation", h.now());
    h.backend("working");
    await h.settle();
    // The main loop waits on its subagent; Herdr calls the pane idle on that Stop.
    h.advance(1000);
    report(SUB, "PreInvocation", h.now() - 500);
    report(MAIN, "Stop", h.now(), { idle: false });
    h.advance(50);
    h.backend("idle");
    h.advance(5000);
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    // An idle reported well after that Stop, with no hook since, is an Esc.
    h.advance(1000);
    h.backend("idle");
    h.advance(2900);
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.advance(100);
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
  });

  it("believes an Esc that just follows the main loop's fully idle Stop, with a subagent since", async () => {
    const h = harness();
    report(MAIN, "Stop", h.now(), { idle: true });
    h.advance(500);
    report(SUB, "PreInvocation", h.now());
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.advance(500);
    h.backend("idle");
    h.advance(3000);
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
    expect(h.states.busy(PANE)).toBe(true);
    // Its own pending Stop stands its window; the left-over subagent adds nothing to it.
    h.advance(AGY_PENDING_MS);
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
  });

  it("must not fire: a subagent killed in a turn whose fully idle Stop was never read holds nothing", async () => {
    const h = harness();
    report(MAIN, "PreInvocation", h.now());
    report(SUB, "PreInvocation", h.now());
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    // The turn ends fully idle and the next starts before the folder is read again.
    h.advance(1000);
    report(MAIN, "Stop", h.now(), { idle: true });
    h.advance(10);
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    h.advance(1000);
    report(MAIN, "Stop", h.now(), { idle: false });
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    // The main conversation's pending Stop lets go after its window; the killed subagent's
    // start, from the turn before, holds nothing beyond it.
    h.advance(AGY_PENDING_MS);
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

  it("must not fire: a lookup that finds nothing mid-turn keeps the proven conversation a while", async () => {
    // The registry reports a lookup that timed out or failed as no conversation at all.
    const h = harness();
    report(MAIN, "PreInvocation", h.now());
    h.backend("working");
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.proven[PANE] = null;
    h.advance(31_000);
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    // The next lookup finds it again: nothing was lost.
    h.proven[PANE] = MAIN;
    h.advance(2_500);
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.advance(10_000);
    report(MAIN, "Stop", h.now(), { idle: true });
    await h.settle();
    expect(h.states.busy(PANE)).toBe(false);
  });

  it("believes a lookup that names another conversation mid-turn at once", async () => {
    const h = harness();
    report(MAIN, "PreInvocation", h.now());
    h.backend("working");
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.proven[PANE] = OTHER;
    h.advance(31_000);
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
  });

  it("proves again soon when another conversation reports just after a proof", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness();
      report(MAIN, "PreInvocation", h.now());
      await h.settle();
      expect(h.proofs()).toBe(1);
      // The pane resumes another conversation, whose first report lands just after the proof;
      // nothing else is written for a while.
      h.advance(500);
      h.proven[PANE] = OTHER;
      report(OTHER, "PreInvocation", h.now(), { root: OTHER });
      await h.settle();
      expect(h.proofs()).toBe(1);
      h.advance(2000);
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.proofs()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a report made while a lookup runs counts as newer than its proof", async () => {
    const h = harness();
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    // The proof expires; the lookup made again still sees the old conversation, and the pane
    // switches to another while it runs.
    h.advance(30_000);
    h.hold();
    await h.settle();
    expect(h.proofs()).toBe(2);
    h.advance(80);
    h.proven[PANE] = OTHER;
    report(OTHER, "PreInvocation", h.now(), { root: OTHER });
    h.advance(40);
    h.release();
    await h.settle();
    h.advance(2000);
    await h.settle();
    expect(h.proofs()).toBe(3);
    expect(h.states.busy(PANE)).toBe(true);
  });

  it("must not fire: a first lookup made before Antigravity could be found is tried again soon", async () => {
    const h = harness();
    h.proven[PANE] = null;
    report(MAIN, "PreInvocation", h.now());
    await h.settle();
    expect(h.states.busy(PANE)).toBeNull();
    h.proven[PANE] = MAIN;
    h.advance(2_000);
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
  });

  it("must not fire: Herdr's conversation change mid-turn, read while it can't say, keeps the turn", async () => {
    const h = harness();
    report(MAIN, "PreInvocation", h.now());
    h.backend("working");
    await h.settle();
    h.advance(1000);
    report(SUB, "PreInvocation", h.now());
    report(MAIN, "Stop", h.now());
    h.backend("done");
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    // Another tab opens: Herdr tells every pane its conversation may have changed, and names
    // none until it settles.
    h.advance(5000);
    h.proven[PANE] = null;
    h.states.onConversationChanged(PANE);
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.advance(1000);
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    // Settled: the same conversation, found again.
    h.proven[PANE] = MAIN;
    h.advance(1500);
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    const proofs = h.proofs();
    h.advance(10_000);
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    expect(h.proofs()).toBe(proofs);
  });

  it("believes a conversation change that names another conversation at once", async () => {
    const h = harness();
    report(MAIN, "PreInvocation", h.now());
    h.backend("working");
    await h.settle();
    expect(h.states.busy(PANE)).toBe(true);
    h.proven[PANE] = OTHER;
    h.states.onConversationChanged(PANE);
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

/** Antigravity's idle input box, which the screen alone reads as idle. */
const IDLE_SCREEN = ["─".repeat(40), "> ", "─".repeat(40)];

describe("with the dialog watch and the event engine", () => {
  /** The hook, the dialog watch and the event engine wired as the agent wires them. */
  function engineHarness(o: { gapMs?: number; screen?: string[] } = {}) {
    const base = 1_000_000;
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
    let rows = o.screen ?? ["> "];
    const screen = () => ({
      cursor: { x: 0, y: rows.length - 1 },
      lines: rows.map((t) => ({ r: [{ t }] })),
    });
    let states: AgyHookStates | null = null;
    let unreadable = false;
    let conversation = MAIN;
    const watch = new DialogWatch({
      read: async () => (unreadable ? null : (screen() as never)),
      deliver: (e) => engine.onBackendEvent(e),
      now: () => clock,
      gapMs: o.gapMs ?? 0,
      busyPollMs: 1,
      hookBusy: (id) => states?.busy(id) ?? null,
    });
    states = new AgyHookStates({
      dir,
      sessions: () => [PANE],
      markers: () => ({ herdr: "w1:p1" }),
      reference: async () => ({ agent: "agy", kind: "id", value: conversation, owner: "o" }),
      changed: (id) => watch.onHookChanged(id),
      deliver: (e) => watch.onAgentState(e),
      now: () => base + clock,
      alive: () => true,
      pollMs: 0,
      watch: false,
    });
    const flush = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 3));
    };
    return {
      engine,
      rings,
      /** The time, in milliseconds from the start, that the hook and the engine see. */
      at: (ms: number) => {
        clock = ms;
      },
      /** The main conversation the pane runs from now on, as a lookup proves it. */
      runs: (next: string) => {
        conversation = next;
      },
      /** Whether reads of the pane's screen fail from now on. */
      unreadable: (fails: boolean) => {
        unreadable = fails;
      },
      /** What the pane's screen shows from now on. */
      show: (next: string[]) => {
        rows = next;
      },
      /** The hook writes a conversation's file now. */
      hook: (
        conversation: string,
        event: "PreInvocation" | "Stop",
        idle = false,
        root = conversation === SUB || conversation === SUB2 ? MAIN : conversation,
      ) => report(conversation, event, base + clock, { idle, root }),
      settle: async () => {
        states!.refresh();
        await flush();
        states!.refresh();
        await flush();
      },
      terminal: (state: AgentState, agent?: string) => {
        const event: AgentStateEvent = {
          type: "agent-state",
          sessionId: PANE,
          state,
          ...(agent !== undefined && { agent }),
          at: clock,
        };
        // As the agent passes it on.
        const passed = states!.onBackendState(event);
        if (!(state === "unknown" && states!.speaks(PANE))) watch.onAgentState(passed);
      },
      stop: () => {
        states!.stop();
        watch.stop();
      },
    };
  }

  it("stays working through Herdr's early stop while a subagent runs, and rings once at the end", async () => {
    const h = engineHarness();
    h.terminal("idle");
    await h.settle();
    h.hook(MAIN, "PreInvocation");
    h.terminal("working");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    // The main loop stops early; Herdr calls the pane done while the subagent still works.
    h.at(9800);
    h.hook(SUB, "PreInvocation");
    h.at(10_000);
    h.hook(MAIN, "Stop");
    h.terminal("done");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.at(20_000);
    h.hook(SUB, "Stop", true);
    h.at(20_010);
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    expect(h.rings).toEqual([]);
    h.at(30_000);
    h.hook(MAIN, "Stop", true);
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  });

  it("rings a turn the next one followed before the folder was read, then works on", async () => {
    const h = engineHarness();
    h.terminal("idle");
    await h.settle();
    h.hook(MAIN, "PreInvocation");
    h.terminal("working");
    await h.settle();
    // The turn ends fully idle and a queued prompt starts the next at once: the service reads
    // the folder only after the next turn's start overwrote the Stop. Herdr says working still.
    h.at(20_000);
    h.hook(MAIN, "Stop", true);
    h.at(20_020);
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.at(40_000);
    h.hook(MAIN, "Stop", true);
    h.terminal("done");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished", "agent-finished"]);
    h.stop();
  });

  it("rings a turn the next one followed as far as waiting on a subagent before a read", async () => {
    const h = engineHarness();
    h.terminal("idle");
    await h.settle();
    h.hook(MAIN, "PreInvocation");
    h.terminal("working");
    await h.settle();
    // All between two reads of the folder: the turn ends, a queued prompt starts the next, whose
    // main loop starts a subagent and stops to wait on it.
    h.at(20_000);
    h.hook(MAIN, "Stop", true);
    h.at(20_020);
    h.hook(MAIN, "PreInvocation");
    h.at(20_030);
    h.hook(SUB, "PreInvocation");
    h.at(20_040);
    h.hook(MAIN, "Stop", false);
    await h.settle();
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.stop();
  });

  it("must not fire: a subagent started right after the main loop's fully idle Stop rings once", async () => {
    const h = engineHarness();
    h.terminal("idle");
    await h.settle();
    h.hook(MAIN, "PreInvocation");
    h.terminal("working");
    await h.settle();
    // Both land between two reads of the folder.
    h.at(20_000);
    h.hook(MAIN, "Stop", true);
    h.hook(SUB, "PreInvocation");
    h.terminal("done");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.at(30_000);
    h.hook(SUB, "Stop", true);
    h.hook(MAIN, "PreInvocation");
    h.terminal("working");
    await h.settle();
    h.at(40_000);
    h.hook(MAIN, "Stop", true);
    h.terminal("done");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  });

  it("a question on screen when the turn stops fully idle rings as a question, not a finish", async () => {
    const question = readFileSync(
      join(
        import.meta.dirname,
        "../../../packages/protocol/test/fixtures/prompt-screens/claude-2.1.353-ask-multi.txt",
      ),
      "utf8",
    )
      .replace(/\n$/, "")
      .split("\n");
    const h = engineHarness({ screen: IDLE_SCREEN });
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.at(20_000);
    h.show(question);
    h.hook(MAIN, "Stop", true);
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("blocked");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-blocked"]);
    h.stop();
  });

  it("the turn after one that finished unread works on where the terminal can't say", async () => {
    const h = engineHarness();
    h.terminal("unknown");
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    h.at(20_000);
    h.hook(MAIN, "Stop", true);
    h.at(20_020);
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.stop();
  });

  it("a turn in a pane whose terminal reports unknown works, and rings at its end", async () => {
    // Herdr names a pane "unknown" when it tracks no agent there, as for a shell pane before
    // agy starts; nothing it says after that is about Antigravity.
    const h = engineHarness({ screen: IDLE_SCREEN });
    h.terminal("unknown");
    await h.settle();
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.at(20_000);
    h.hook(MAIN, "Stop", true);
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  });

  it("must not fire: the terminal's unknown again after a turn cancelled with Esc rings nothing", async () => {
    const h = engineHarness({ gapMs: 300, screen: IDLE_SCREEN });
    h.terminal("unknown");
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    // Esc runs no hook: the start of work lapses, and the terminal says unknown again while the
    // screen's second read is still to come.
    for (let ms = 1000; ms <= AGY_BUSY_MS; ms += 1000) {
      h.at(ms);
      await h.settle();
    }
    h.terminal("unknown");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await h.settle();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings).toEqual([]);
    h.stop();
  });

  it("an unknown report from the terminal mid-turn keeps the hook's word", async () => {
    const h = engineHarness({ screen: IDLE_SCREEN });
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.at(5000);
    h.terminal("unknown");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.at(20_000);
    h.hook(MAIN, "Stop", true);
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  });

  it("rings a turn whose next one starts within the screen's two reads", async () => {
    const h = engineHarness({ gapMs: 500 });
    h.terminal("idle");
    await h.settle();
    h.hook(MAIN, "PreInvocation");
    h.terminal("working");
    await h.settle();
    // Herdr calls it done while a subagent runs: the screen's reads keep it working.
    h.at(5000);
    h.hook(SUB, "PreInvocation");
    h.hook(MAIN, "Stop");
    h.terminal("done");
    await h.settle();
    h.at(15_000);
    h.hook(SUB, "Stop", true);
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.at(20_000);
    h.hook(MAIN, "Stop", true);
    await h.settle();
    // The follow-up starts before the second read could confirm the end.
    h.at(20_300);
    h.hook(MAIN, "PreInvocation");
    h.terminal("working");
    await h.settle();
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.stop();
  });

  it("replays a live end where the last subagent stops after the main loop: one ring, soon", async () => {
    // agy build 93, two subagents; seconds from the prompt. The main loop's last Stop says work
    // is pending (it judged itself while subagent A was still closing); A's fully idle Stop
    // lands a second later (11:10:05), B's last was earlier (11:09:48); then nothing.
    type Step = [conversation: string, event: "PreInvocation" | "Stop", idle?: boolean];
    const timeline: [number, Step[]][] = [
      [500, [[MAIN, "PreInvocation"]]],
      [
        5600,
        [
          [SUB, "PreInvocation"],
          [SUB2, "PreInvocation"],
          [MAIN, "PreInvocation"],
        ],
      ],
      [9100, [[MAIN, "Stop", false]]],
      [30_000, [[SUB2, "PreInvocation"]]],
      [48_000, [[SUB2, "Stop", true]]],
      [48_100, [[MAIN, "PreInvocation"]]],
      [52_000, [[SUB, "PreInvocation"]]],
      [64_000, [[MAIN, "Stop", false]]],
      [65_000, [[SUB, "Stop", true]]],
    ];
    const h = engineHarness();
    h.terminal("idle");
    await h.settle();
    const events = new Map(timeline);
    let rungAt: number | null = null;
    for (let ms = 500; ms <= 72_000; ms += 100) {
      h.at(ms);
      const steps = events.get(ms) ?? [];
      for (const [conversation, event, idle] of steps) h.hook(conversation, event, idle);
      const main = steps.find(([conversation]) => conversation === MAIN);
      if (main) {
        h.at(ms + 50);
        h.terminal(main[1] === "Stop" ? "done" : "working");
      }
      await h.settle();
      if (rungAt === null && h.rings.length) rungAt = ms;
      if (ms < 65_000)
        expect({ ms, state: h.engine.stateOf(PANE) }).toEqual({ ms, state: "running" });
    }
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    expect(rungAt).not.toBeNull();
    expect(rungAt!).toBeGreaterThanOrEqual(65_000 + AGY_QUIET_MS);
    expect(rungAt!).toBeLessThanOrEqual(65_000 + AGY_QUIET_MS + 1000);
    // Nothing more when the 45 s pending window would have run out.
    for (const ms of [80_000, 110_000, 120_000]) {
      h.at(ms);
      await h.settle();
    }
    expect(h.rings).toHaveLength(1);
    expect(h.engine.stateOf(PANE)).toBe("finished");
    h.stop();
  }, 20_000);

  it("must not fire: a main loop that wakes within the quiet spell works on, one ring at the end", async () => {
    const h = engineHarness();
    h.terminal("idle");
    await h.settle();
    const steps: [number, () => void][] = [
      [500, () => h.hook(MAIN, "PreInvocation")],
      [5000, () => (h.hook(SUB, "PreInvocation"), h.hook(MAIN, "Stop", false))],
      [20_000, () => h.hook(SUB, "Stop", true)],
      // The main loop wakes on the result 4.9 s later, works, and ends for real.
      [24_900, () => h.hook(MAIN, "PreInvocation")],
      [40_000, () => h.hook(MAIN, "Stop", true)],
    ];
    const at = new Map(steps);
    for (let ms = 500; ms <= 60_000; ms += 100) {
      h.at(ms);
      at.get(ms)?.();
      if (ms === 500) h.terminal("working");
      if (ms === 5000) h.terminal("done");
      await h.settle();
      if (ms < 40_000)
        expect({ ms, state: h.engine.stateOf(PANE) }).toEqual({ ms, state: "running" });
    }
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  });

  /** Antigravity's idle input box, which the screen alone reads as idle. */
  const IDLE_BOX = ["─".repeat(40), "> ", "─".repeat(40)];

  it("must not fire: a turn cancelled with Esc where no terminal reports state ends without a ring", async () => {
    // tmux or iTerm2: only the hook speaks. Esc runs no hook, so the start of work lapses.
    const h = engineHarness({ screen: IDLE_BOX });
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    for (let ms = 1000; ms <= AGY_BUSY_MS + 2000; ms += 1000) {
      h.at(ms);
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings).toEqual([]);
    h.stop();
  });

  it("must not fire: a turn cancelled with Esc while a subagent works, with no terminal, ends without a ring", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    h.at(5000);
    h.hook(SUB, "PreInvocation");
    h.at(6000);
    // The main loop waits on its subagent; Esc at 10 s runs no hook.
    h.hook(MAIN, "Stop", false);
    for (let ms = 7000; ms <= 5000 + AGY_BUSY_MS + 2000; ms += 1000) {
      h.at(ms);
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings).toEqual([]);
    h.stop();
  });

  it("must not fire: a subagent outlasting the main loop's pending Stop keeps the quiet spell busy", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    const steps = new Map<number, () => void>([
      [500, () => h.hook(MAIN, "PreInvocation")],
      [2000, () => h.hook(SUB, "PreInvocation")],
      // The main loop waits on its subagent longer than a pending Stop stands.
      [3000, () => h.hook(MAIN, "Stop", false)],
      [20_000, () => h.hook(SUB, "PreInvocation")],
      [40_000, () => h.hook(SUB, "PreInvocation")],
      [50_000, () => h.hook(SUB, "Stop", true)],
      // The main loop wakes on the result late, but within the quiet spell.
      [51_500, () => h.hook(MAIN, "PreInvocation")],
      [60_000, () => h.hook(MAIN, "Stop", true)],
    ]);
    for (let ms = 500; ms <= 62_000; ms += 100) {
      h.at(ms);
      steps.get(ms)?.();
      await h.settle();
      if (ms < 60_000)
        expect({ ms, state: h.engine.stateOf(PANE) }).toEqual({ ms, state: "running" });
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  }, 20_000);

  it("rings a subagent longer than the start window whose screen shows the work, with no terminal", async () => {
    const RULE = "─".repeat(40);
    const running = (ms: number) => [`⣻  Running command... ${ms / 1000}s`, RULE, "> ", RULE];
    const h = engineHarness({ screen: running(0) });
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    h.at(5000);
    h.hook(SUB, "PreInvocation");
    h.at(6000);
    h.hook(MAIN, "Stop", false);
    for (let ms = 7000; ms <= 90_000; ms += 1000) {
      h.at(ms);
      h.show(running(ms));
      await h.settle();
      expect({ ms, state: h.engine.stateOf(PANE) }).toEqual({ ms, state: "running" });
    }
    h.show(IDLE_BOX);
    h.hook(SUB, "Stop", true);
    for (let ms = 90_500; ms <= 90_000 + AGY_QUIET_MS + 2000; ms += 500) {
      h.at(ms);
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  }, 20_000);

  it("must not fire: a turn cancelled with Esc, then another conversation resumed, ends without a ring", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    // An earlier conversation in this pane ran a turn to its end.
    h.runs(OTHER);
    h.hook(OTHER, "PreInvocation");
    await h.settle();
    h.at(5000);
    h.hook(OTHER, "Stop", true);
    for (let ms = 5500; ms <= 8000; ms += 500) {
      h.at(ms);
      await h.settle();
    }
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    // A new conversation's turn, cancelled with Esc at 15 s; the earlier one is resumed at 20 s.
    h.runs(MAIN);
    h.at(10_000);
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    for (let ms = 10_500; ms <= 80_000; ms += 500) {
      h.at(ms);
      if (ms === 20_000) h.runs(OTHER);
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    // The resumed conversation's next turn rings at its end.
    h.hook(OTHER, "PreInvocation");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.at(95_000);
    h.hook(OTHER, "Stop", true);
    for (let ms = 95_500; ms <= 98_000; ms += 500) {
      h.at(ms);
      await h.settle();
    }
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished", "agent-finished"]);
    h.stop();
  }, 20_000);

  it("rings a turn of another conversation that ends before the pane is proved to run it", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    h.hook(MAIN, "PreInvocation");
    for (let ms = 0; ms <= 30_000; ms += 1000) {
      h.at(ms);
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("running");
    // Just after the pane was proved again: Esc, then another conversation resumed, whose short
    // turn ends within the 2 s before the pane is proved again.
    h.runs(OTHER);
    h.at(30_300);
    h.hook(OTHER, "PreInvocation");
    await h.settle();
    h.at(31_800);
    h.hook(OTHER, "Stop", true);
    await h.settle();
    for (let ms = 32_000; ms <= 35_000; ms += 500) {
      h.at(ms);
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  });

  it("rings a turn that ended on the quiet rule when a subagent it killed lapses later", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    const steps = new Map<number, () => void>([
      [0, () => h.hook(MAIN, "PreInvocation")],
      [2000, () => (h.hook(SUB, "PreInvocation"), h.hook(SUB2, "PreInvocation"))],
      // The main loop kills the first subagent (no Stop), and the turn ends with the main loop's
      // last Stop saying pending and the other subagent's fully idle one a second later.
      [30_000, () => h.hook(MAIN, "Stop", false)],
      [31_000, () => h.hook(SUB2, "Stop", true)],
    ]);
    for (let ms = 0; ms <= 70_000; ms += 1000) {
      h.at(ms);
      steps.get(ms)?.();
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  }, 20_000);

  it("rings the turn after a cancelled one that ends on the quiet rule, with no terminal", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    for (let ms = 1000; ms <= AGY_BUSY_MS + 2000; ms += 1000) {
      h.at(ms);
      await h.settle();
    }
    expect(h.rings).toEqual([]);
    // The next turn: its last subagent stops fully idle a second after the main loop.
    const steps = new Map<number, () => void>([
      [63_000, () => h.hook(MAIN, "PreInvocation")],
      [65_000, () => (h.hook(SUB, "PreInvocation"), h.hook(MAIN, "Stop", false))],
      [75_000, () => h.hook(MAIN, "Stop", false)],
      [76_000, () => h.hook(SUB, "Stop", true)],
    ]);
    for (let ms = 62_500; ms <= 85_000; ms += 500) {
      h.at(ms);
      steps.get(ms)?.();
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  }, 20_000);

  it("rings a single step longer than the start window whose screen shows the work", async () => {
    const RULE = "─".repeat(40);
    const h = engineHarness({ screen: ["⣻  Running command... 1s", RULE, "> ", RULE] });
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    for (let ms = 1000; ms <= 90_000; ms += 1000) {
      h.at(ms);
      // The command's timer ticks on screen.
      h.show([`⣻  Running command... ${ms / 1000}s`, RULE, "> ", RULE]);
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.show(IDLE_BOX);
    h.hook(MAIN, "Stop", true);
    for (let ms = 90_500; ms <= 95_000; ms += 500) {
      h.at(ms);
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  }, 20_000);

  it("rings a step longer than the start window whose screen couldn't be read as it lapsed", async () => {
    const RULE = "─".repeat(40);
    const running = (ms: number) => [`⣻  Running command... ${ms / 1000}s`, RULE, "> ", RULE];
    const h = engineHarness({ screen: running(0) });
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    for (let ms = 1000; ms <= 90_000; ms += 1000) {
      h.at(ms);
      h.show(running(ms));
      // The read made as the start of work lapses fails; later ones show the work going on.
      h.unreadable(ms === AGY_BUSY_MS);
      await h.settle();
    }
    h.unreadable(false);
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.show(IDLE_SCREEN);
    h.hook(MAIN, "Stop", true);
    for (let ms = 90_500; ms <= 95_000; ms += 500) {
      h.at(ms);
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  }, 20_000);

  it("a turn whose main loop's last Stop said pending, with no terminal, still rings when it lapses", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    h.hook(MAIN, "PreInvocation");
    await h.settle();
    h.at(20_000);
    h.hook(MAIN, "Stop", false);
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
    for (let ms = 21_000; ms <= 20_000 + AGY_PENDING_MS + 2000; ms += 1000) {
      h.at(ms);
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  });

  it("replays a live turn with two subagents: working throughout, one ring at the end", async () => {
    // agy build 91, two parallel subagents running `sleep 15` and `sleep 30`; seconds from the
    // prompt. Herdr reports working when the main loop starts and done whenever it stops, even
    // with work pending.
    const SUB_A = SUB;
    const SUB_B = SUB2;
    type Step = [conversation: string, event: "PreInvocation" | "Stop", idle?: boolean];
    const timeline: [number, Step[]][] = [
      [500, [[MAIN, "PreInvocation"]]],
      [
        5600,
        [
          [SUB_A, "PreInvocation"],
          [SUB_B, "PreInvocation"],
          [MAIN, "PreInvocation"],
        ],
      ],
      // The main loop waits on its subagents.
      [9100, [[MAIN, "Stop", false]]],
      [20_200, [[SUB_B, "PreInvocation"]]],
      [20_700, [[SUB_A, "PreInvocation"]]],
      // Each subagent's command still runs in the background: from 24.8 s every conversation's
      // last event is a Stop, none fully idle.
      [22_800, [[SUB_B, "Stop", false]]],
      [24_800, [[SUB_A, "Stop", false]]],
      [25_400, [[SUB_B, "PreInvocation"]]],
      [
        30_000,
        [
          [SUB_B, "PreInvocation"],
          [MAIN, "PreInvocation"],
        ],
      ],
      // Subagent A still runs `sleep 30`.
      [
        33_000,
        [
          [SUB_B, "Stop", true],
          [MAIN, "Stop", false],
        ],
      ],
      [41_100, [[SUB_A, "PreInvocation"]]],
      [
        45_600,
        [
          [SUB_A, "PreInvocation"],
          [MAIN, "PreInvocation"],
        ],
      ],
      [47_700, [[SUB_A, "Stop", true]]],
      // The real end.
      [49_700, [[MAIN, "Stop", true]]],
    ];
    const h = engineHarness();
    h.terminal("idle");
    await h.settle();
    const events = new Map(timeline);
    let started = false;
    for (let ms = 500; ms <= 49_700; ms += 100) {
      h.at(ms);
      const steps = events.get(ms) ?? [];
      for (const [conversation, event, idle] of steps) h.hook(conversation, event, idle);
      // Herdr's report lands a moment after the hook's file.
      const main = steps.find(([conversation]) => conversation === MAIN);
      if (main) {
        h.at(ms + 50);
        h.terminal(main[1] === "Stop" ? "done" : "working");
      }
      await h.settle();
      if (ms === 500) started = true;
      if (started && ms < 49_700) {
        expect({ ms, state: h.engine.stateOf(PANE) }).toEqual({ ms, state: "running" });
        expect(h.rings).toEqual([]);
      }
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    // Nothing more rings while it stays finished.
    for (const ms of [55_000, 80_000, 120_000]) {
      h.at(ms);
      await h.settle();
    }
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings).toHaveLength(1);
    h.stop();
  });

  /** A Herdr pane at work on a turn: the hook's start and Herdr's own report of it. */
  async function herdrTurn(h: ReturnType<typeof engineHarness>) {
    h.terminal("idle", "agy");
    await h.settle();
    h.hook(MAIN, "PreInvocation");
    h.terminal("working", "agy");
    await h.settle();
    expect(h.engine.stateOf(PANE)).toBe("running");
  }

  /** Steps the clock from `from` to `to` every `step` ms, settling at each. */
  async function run(h: ReturnType<typeof engineHarness>, from: number, to: number, step = 500) {
    for (let ms = from; ms <= to; ms += step) {
      h.at(ms);
      await h.settle();
    }
  }

  it("must not fire: a turn cancelled with Esc on Herdr, which reports done soon after, ends without a ring", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    await herdrTurn(h);
    // Esc at 10 s runs no hook; Herdr calls the pane done two seconds later.
    h.at(12_000);
    h.terminal("done");
    await h.settle();
    await run(h, 12_500, AGY_BUSY_MS + 5000);
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings).toEqual([]);
    h.stop();
  }, 20_000);

  it.each([
    ["done a few seconds after Esc", [[12_000, "done"]]],
    ["nothing after its done on the main loop's Stop", []],
    [
      "working, then done once the subagent's start lapsed",
      [
        [7000, "working"],
        [68_000, "done"],
      ],
    ],
  ] as [string, [number, AgentState][]][])(
    "must not fire: a turn cancelled with Esc on Herdr while a subagent works ends without a ring (Herdr: %s)",
    async (_, reports) => {
      const h = engineHarness({ screen: IDLE_BOX });
      await herdrTurn(h);
      h.at(5000);
      h.hook(SUB, "PreInvocation");
      // The main loop waits on its subagent; Herdr calls the pane done on that Stop.
      h.at(6000);
      h.hook(MAIN, "Stop", false);
      h.at(6050);
      h.terminal("done");
      await h.settle();
      expect(h.engine.stateOf(PANE)).toBe("running");
      // Esc at 10 s runs no hook.
      const at = new Map(reports);
      for (let ms = 6500; ms <= 5000 + AGY_BUSY_MS + 10_000; ms += 500) {
        h.at(ms);
        const state = at.get(ms);
        if (state) h.terminal(state);
        await h.settle();
      }
      expect(h.engine.stateOf(PANE)).toBe("finished");
      expect(h.rings).toEqual([]);
      h.stop();
    },
    20_000,
  );

  it.each([
    ["after", 20_050],
    ["before", 19_000],
  ])(
    "rings a real end on Herdr: the main loop's fully idle Stop, Herdr's done just %s it",
    async (_, doneAt) => {
      const h = engineHarness({ screen: IDLE_BOX });
      await herdrTurn(h);
      const steps = new Map<number, () => void>([
        [20_000, () => h.hook(MAIN, "Stop", true)],
        [doneAt, () => h.terminal("done")],
      ]);
      for (let ms = 18_000; ms <= 30_000; ms += 50) {
        h.at(ms);
        steps.get(ms)?.();
        if (steps.has(ms)) await h.settle();
      }
      await run(h, 30_000, 35_000);
      expect(h.engine.stateOf(PANE)).toBe("finished");
      expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
      h.stop();
    },
    20_000,
  );

  it("rings a real end on Herdr where the main loop's last Stop said pending and its subagent ends after", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    await herdrTurn(h);
    h.at(5000);
    h.hook(SUB, "PreInvocation");
    h.at(6000);
    h.hook(MAIN, "Stop", false);
    // Herdr's done within 3 s of the main loop's pending Stop is that Stop's echo, not Esc.
    h.at(7500);
    h.terminal("done");
    await h.settle();
    await run(h, 8000, 20_000);
    expect(h.engine.stateOf(PANE)).toBe("running");
    h.hook(SUB, "Stop", true);
    await run(h, 20_500, 20_000 + AGY_QUIET_MS + 3000);
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  }, 20_000);

  it("rings a subagent on Herdr longer than the start window whose screen shows the work", async () => {
    const RULE = "─".repeat(40);
    const running = (ms: number) => [`⣻  Running command... ${ms / 1000}s`, RULE, "> ", RULE];
    const h = engineHarness({ screen: running(0) });
    await herdrTurn(h);
    h.at(5000);
    h.hook(SUB, "PreInvocation");
    h.at(6000);
    h.hook(MAIN, "Stop", false);
    h.at(6050);
    h.terminal("done");
    for (let ms = 7000; ms <= 90_000; ms += 1000) {
      h.at(ms);
      h.show(running(ms));
      await h.settle();
      expect({ ms, state: h.engine.stateOf(PANE) }).toEqual({ ms, state: "running" });
    }
    h.show(IDLE_BOX);
    h.hook(SUB, "Stop", true);
    await run(h, 90_500, 90_000 + AGY_QUIET_MS + 2000);
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  }, 20_000);

  it("rings a step longer than the start window on Herdr whose done lands before its Stop is read", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    await herdrTurn(h);
    await run(h, 1000, 65_000, 1000);
    expect(h.engine.stateOf(PANE)).toBe("running");
    // The step ends at 65 s: Herdr's done comes before the folder read sees the fully idle Stop.
    h.at(65_010);
    h.terminal("done", "agy");
    await new Promise((resolve) => setTimeout(resolve, 5));
    h.at(65_040);
    h.hook(MAIN, "Stop", true);
    await run(h, 65_100, 70_000);
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  }, 20_000);

  it("must not fire: Herdr's done from the turn before doesn't silence the next turn's end", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    await herdrTurn(h);
    h.at(5000);
    h.hook(MAIN, "Stop", true);
    h.terminal("done", "agy");
    await run(h, 5500, 8000);
    expect(h.rings).toHaveLength(1);
    // The next turn, which Herdr never reports as working, has a step longer than the start window.
    h.at(10_000);
    h.hook(MAIN, "PreInvocation");
    await run(h, 10_000, 75_000, 1000);
    h.hook(MAIN, "Stop", true);
    await run(h, 75_500, 80_000);
    expect(h.engine.stateOf(PANE)).toBe("finished");
    // It rings: the screen alone ends it once the start lapses, as before the hook.
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished", "agent-finished"]);
    h.stop();
  }, 20_000);

  it("must not fire: Herdr's done then idle after Esc, at once or later, ring nothing", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    await herdrTurn(h);
    await run(h, 1000, AGY_BUSY_MS + 2000, 1000);
    // Esc once the start lapsed; Herdr says done, then idle in the same millisecond.
    h.terminal("done", "agy");
    h.terminal("idle", "agy");
    await run(h, AGY_BUSY_MS + 2500, AGY_BUSY_MS + 8000);
    expect(h.engine.stateOf(PANE)).toBe("finished");
    // The owner looks at the pane later: Herdr's done becomes idle, the same stop.
    h.terminal("done", "agy");
    await h.settle();
    h.terminal("idle", "agy");
    await run(h, AGY_BUSY_MS + 8500, AGY_BUSY_MS + 14_000);
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings).toEqual([]);
    h.stop();
  }, 20_000);

  it("must not fire: Herdr's idle after its done, while the screen confirms the quiet end, rings nothing", async () => {
    const h = engineHarness({ gapMs: 500, screen: IDLE_BOX });
    await herdrTurn(h);
    h.at(12_000);
    h.terminal("done", "agy");
    await run(h, 12_500, 15_000);
    // The quiet end is being confirmed by the screen's second read when Herdr's done turns idle.
    h.at(15_100);
    await h.settle();
    h.terminal("idle", "agy");
    await new Promise((resolve) => setTimeout(resolve, 600));
    await run(h, 15_500, 20_000);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings).toEqual([]);
    h.stop();
  }, 20_000);

  it("rings a queued turn after Herdr's late done of the turn before, which it never followed with working", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    await herdrTurn(h);
    // The turn ends and a queued prompt starts the next before the folder is read; Herdr's done
    // of the first lands after.
    h.at(20_000);
    h.hook(MAIN, "Stop", true);
    h.at(20_050);
    h.hook(MAIN, "PreInvocation");
    h.at(20_075);
    await h.settle();
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.at(20_400);
    h.terminal("done", "agy");
    // Herdr's done after the hook's last event stands as before: the screen decides, so this one
    // may ring early, but never goes quiet.
    await run(h, 20_500, 35_000);
    h.hook(MAIN, "Stop", true);
    await run(h, 35_500, 38_000);
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished", "agent-finished"]);
    h.stop();
  }, 20_000);

  it("must not fire: a pane left by an Esc long ago, first seen idle, doesn't show working", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    h.hook(MAIN, "PreInvocation");
    h.at(120_000);
    h.terminal("idle", "agy");
    for (let ms = 120_000; ms <= 125_000; ms += 250) {
      h.at(ms);
      await h.settle();
      expect({ ms, state: h.engine.stateOf(PANE) }).toEqual({ ms, state: "finished" });
    }
    expect(h.rings).toEqual([]);
    h.stop();
  }, 20_000);

  it("rings a Herdr turn where Antigravity's hook never reported, as before", async () => {
    const h = engineHarness({ screen: IDLE_BOX });
    h.terminal("idle");
    await h.settle();
    h.terminal("working");
    await h.settle();
    h.at(12_000);
    h.terminal("done");
    await run(h, 12_500, 20_000);
    expect(h.engine.stateOf(PANE)).toBe("finished");
    expect(h.rings.map((r) => r.reason)).toEqual(["agent-finished"]);
    h.stop();
  });
});

describe("AgyHookStates: slow watched polling and exact timers", () => {
  it("picks up a missed watcher event on the slow poll, keeps exact grace timers, and polls at 1 s on watcher error", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const changed: string[] = [];
    const states = new AgyHookStates({
      dir,
      sessions: () => [PANE],
      markers: () => ({ herdr: "w1:p1" }),
      reference: async () => ({ agent: "agy", kind: "id", value: MAIN, owner: "o" }),
      changed: (id) => changed.push(id),
      deliver: () => {},
      alive: () => true,
    });
    onTestFinished(() => states.stop());
    states.start();

    const folder = (states as unknown as { folder: { watcher: FSWatcher | null } }).folder;
    expect(folder.watcher).not.toBeNull();
    folder.watcher!.removeAllListeners("change");

    report(MAIN, "PreInvocation", Date.now());
    await vi.advanceTimersByTimeAsync(14_000);
    expect(states.busy(PANE)).toBeNull();

    // Picked up at the 15 s slow poll.
    await vi.advanceTimersByTimeAsync(1000);
    expect(states.busy(PANE)).toBe(true);

    // Terminal stop grace (3 s) settles on its own exact timer before the next 15 s poll.
    await vi.advanceTimersByTimeAsync(500);
    states.onBackendState({ type: "agent-state", sessionId: PANE, state: "idle", at: Date.now() });
    await vi.advanceTimersByTimeAsync(2999);
    expect(states.busy(PANE)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(states.busy(PANE)).toBeNull();

    // Watcher failure drops back to the 1 s poll until the folder can be watched again.
    const oldWatcher = folder.watcher!;
    rmSync(dir, { recursive: true, force: true });
    oldWatcher.emit("error", new Error("watcher failed"));
    expect(folder.watcher).toBeNull();
    mkdirSync(dir);
    report(MAIN, "Stop", Date.now(), { idle: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(states.busy(PANE)).toBe(false);
    expect(folder.watcher).not.toBeNull();
    expect(changed.length).toBeGreaterThan(0);
  });
});

it("speaks for a pane as soon as it is listed, when its hook wrote first", async () => {
  let listed: string[] = [];
  const h = harness({ sessions: () => listed });
  report(MAIN, "PreInvocation", h.now());
  await h.settle();
  expect(h.states.speaks(PANE)).toBe(false);
  listed = [PANE];
  h.states.settle();
  await vi.waitFor(() => expect(h.states.busy(PANE)).toBe(true));
});

it("lets go in time of a proof whose renewal never ends", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const h = harness();
  report(MAIN, "Stop", h.now(), { idle: true });
  await h.settle();
  expect(h.states.speaks(PANE)).toBe(true);
  h.hang();
  // The clock the states read and the timers they set, together.
  for (let waited = 0; waited < 40_000; waited += 1000) {
    h.advance(1000);
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(h.delivered.at(-1)).toMatchObject({ sessionId: PANE, state: "unknown" });
});
