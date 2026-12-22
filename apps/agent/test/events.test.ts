import type { CtrlMessage } from "@shellbell/protocol";
import { describe, expect, it } from "vitest";
import { BackendRegistry } from "../src/backends/registry.js";
import { EventEngine } from "../src/events.js";
import { createLogger } from "../src/log.js";
import { Notifier } from "../src/notifier.js";
import { FakeBackend } from "./fakes/fake-backend.js";

function engine(readsAgentState?: (sessionId: string) => boolean) {
  let t = 1_000_000;
  const now = () => t;
  const e = new EventEngine({
    notifyMinCommandMs: 10_000,
    idleQuietMs: 4000,
    idleMinActiveMs: 1500,
    ...(readsAgentState && { readsAgentState }),
    now,
  });
  const events: string[] = [];
  const rings: string[] = [];
  e.on("event", (ev) =>
    events.push(`${ev.kind}:${ev.sessionId}:${ev.exitCode ?? ""}:${ev.durationMs ?? ""}`),
  );
  e.on("ring", (r) => rings.push(`${r.kind}:${r.sessionId}`));
  /** Advance the clock AND run the 1 s sweep, every second as the agent does. */
  const advance = (ms: number) => {
    for (const end = t + ms; t < end; ) {
      t = Math.min(end, t + 1000);
      e.tick();
    }
  };
  /** Advance the clock WITHOUT sweeping — models time passing between ticks. */
  const jump = (ms: number) => {
    t += ms;
  };
  return { e, events, rings, advance, jump, now: () => t };
}

describe("EventEngine", () => {
  it("does not treat accepted password input with no output as activity for idle notifications", async () => {
    const { e, events, rings, advance } = engine();
    const registry = new BackendRegistry(createLogger({ stdout: false }));
    const backend = new FakeBackend();
    backend.addSession("S", {});
    registry.add(backend);
    registry.on((event) => e.onBackendEvent(event));
    await registry.sendText("iterm2:S", "p");
    advance(2000);
    await registry.sendText("iterm2:S", "w");
    advance(5000);
    expect(events).toEqual([]);
    expect(rings).toEqual([]);
    backend.emit({ type: "screen-changed", sessionId: "S" });
    advance(2000);
    backend.emit({ type: "screen-changed", sessionId: "S" });
    advance(5000);
    expect(events).toEqual(["idle:iterm2:S::2000"]);
    expect(rings).toEqual(["idle:iterm2:S"]);
  });

  it("prompt path: command-end emits prompt event; rings only for long commands", () => {
    const { e, events, rings, advance, now } = engine();
    e.onBackendEvent({ type: "command-start", sessionId: "S", command: "sleep 1", at: now() });
    expect(e.stateOf("S")).toBe("running");
    advance(2000);
    e.onBackendEvent({ type: "command-end", sessionId: "S", exitCode: 0, at: now() });
    expect(events).toEqual(["prompt:S:0:2000"]);
    expect(rings).toEqual([]);
    e.onBackendEvent({ type: "command-start", sessionId: "S", command: "make", at: now() });
    advance(12_000);
    e.onBackendEvent({ type: "command-end", sessionId: "S", exitCode: 2, at: now() });
    expect(events[1]).toBe("prompt:S:2:12000");
    expect(rings).toEqual(["prompt:S"]);
    expect(e.stateOf("S")).toBe("finished");
    e.onBackendEvent({ type: "prompt", sessionId: "S", at: now() });
    expect(e.stateOf("S")).toBe("editing");
  });

  it("idle path: activity ≥1.5 s then quiet ≥4 s → idle event + ring; not while editing; not twice", () => {
    const { e, events, rings, advance } = engine();
    e.onBackendEvent({ type: "screen-changed", sessionId: "T" });
    advance(1000);
    e.onBackendEvent({ type: "screen-changed", sessionId: "T" });
    advance(1000);
    e.onBackendEvent({ type: "screen-changed", sessionId: "T" });
    advance(3000);
    expect(events).toEqual([]);
    advance(1500);
    expect(events).toEqual(["idle:T::2000"]);
    expect(rings).toEqual(["idle:T"]);
    advance(5000);
    expect(events.length).toBe(1);
    // editing suppresses the ring but not the event
    e.onBackendEvent({ type: "prompt", sessionId: "T", at: 0 });
    e.onBackendEvent({ type: "screen-changed", sessionId: "T" });
    advance(2000);
    e.onBackendEvent({ type: "screen-changed", sessionId: "T" });
    advance(5000);
    expect(events.length).toBe(2);
    expect(rings.length).toBe(1);
  });

  it("idle ring is deduped within 5 s of a prompt ring", () => {
    const { e, rings, advance, jump, now } = engine();
    e.onBackendEvent({ type: "command-start", sessionId: "U", command: "x", at: now() });
    e.onBackendEvent({ type: "screen-changed", sessionId: "U" });
    // `jump`, not `advance`: the command is still running, so no sweep may run yet. Ticking here
    // would legitimately fire an idle ring before the command ended.
    jump(2000);
    e.onBackendEvent({ type: "screen-changed", sessionId: "U" });
    jump(11_000);
    e.onBackendEvent({ type: "command-end", sessionId: "U", exitCode: 0, at: now() });
    expect(rings).toEqual(["prompt:U"]);

    // The command ended, output resumes, then goes quiet: the idle EVENT fires but the ring is
    // suppressed because the prompt ring is still inside the dedupe window.
    e.onBackendEvent({ type: "screen-changed", sessionId: "U" });
    jump(2000);
    e.onBackendEvent({ type: "screen-changed", sessionId: "U" });
    advance(4000);
    expect(rings).toEqual(["prompt:U"]);
  });

  it("exit event on session removal, no ring", () => {
    const { e, events, rings } = engine();
    e.onBackendEvent({ type: "session-removed", sessionId: "V" });
    expect(events).toEqual(["exit:V::"]);
    expect(rings).toEqual([]);
  });

  it("times each observed state change, even several between two session lists", () => {
    const { e, now, jump } = engine();
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "working", at: now() });
    // A state first seen has no known start.
    expect(e.activityOf("H").stateSince).toBeUndefined();
    jump(1000);
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "blocked", at: now() });
    const blockedAt = now();
    expect(e.activityOf("H").stateSince).toBe(blockedAt);
    jump(50);
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "working", at: now() });
    expect(e.activityOf("H").stateSince).toBe(blockedAt + 50);
  });

  it("reports a session's last screen change and whether its agent reports its own state", () => {
    const { e, now, jump } = engine();
    expect(e.activityOf("H")).toEqual({ reportsAgentState: false });
    e.onBackendEvent({ type: "screen-changed", sessionId: "H" });
    expect(e.activityOf("H")).toEqual({ activeAt: now(), reportsAgentState: false });
    jump(500);
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "working", at: now() });
    expect(e.activityOf("H")).toEqual({ activeAt: now() - 500, reportsAgentState: true });
    // The terminal can't tell any more, as when the agent left the pane.
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "unknown", at: now() });
    expect(e.activityOf("H").reportsAgentState).toBe(false);
  });

  it("does not ring as quiet for an agent's own activity once it left the pane", () => {
    const { e, rings, advance, now } = engine();
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "idle", at: now() });
    // The owner works with the agent at its prompt, then quits it.
    for (let i = 0; i < 4; i++) {
      e.onBackendEvent({ type: "screen-changed", sessionId: "H" });
      advance(1000);
    }
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "unknown", at: now() });
    advance(10_000);
    expect(rings).toEqual([]);
    // The shell's own activity after it still rings as before.
    for (let i = 0; i < 3; i++) {
      e.onBackendEvent({ type: "screen-changed", sessionId: "H" });
      advance(1000);
    }
    advance(5000);
    expect(rings).toEqual(["idle:H"]);
  });

  it("agent-state: blocked rings on a transition, never on the first sighting", () => {
    const { e, events, rings, now } = engine();
    // Bootstrap: the pane is already blocked the first time we see it. State only, no ring.
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "blocked", at: now() });
    expect(e.stateOf("H")).toBe("blocked");
    expect(events).toEqual(["blocked:H::"]);
    expect(rings).toEqual([]);

    // A real transition rings immediately.
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "working", at: now() });
    expect(e.stateOf("H")).toBe("running");
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "blocked", at: now() });
    expect(rings).toEqual(["blocked:H"]);

    // Repeats are no-ops.
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "blocked", at: now() });
    expect(rings).toEqual(["blocked:H"]);
    expect(events).toEqual(["blocked:H::", "blocked:H::"]);
  });

  it("agent-state: a herdr restart re-adopts a blocked pane without ringing", () => {
    // the backend removes every session when its socket dies, so the engine forgets
    // the pane; when herdr comes back the same pane is a FIRST sighting again, even though it
    // was `working` before the restart and is `blocked` after it.
    const { e, rings, now } = engine();
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "working", at: now() });
    e.onBackendEvent({ type: "session-removed", sessionId: "H" });
    e.onBackendEvent({ type: "session-added", sessionId: "H" });
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "blocked", at: now() });
    expect(rings).toEqual([]);
    expect(e.stateOf("H")).toBe("blocked");
  });

  it("agent-state: working -> idle emits prompt, and rings past notifyMinCommandMs", () => {
    const { e, events, rings, jump, now } = engine();
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "working", at: now() });
    jump(2000);
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "idle", at: now() });
    expect(events).toEqual(["prompt:H::2000"]);
    expect(rings).toEqual([]);
    expect(e.stateOf("H")).toBe("finished");

    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "working", at: now() });
    jump(12_000);
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "done", at: now() });
    expect(events[1]).toBe("prompt:H::12000");
    expect(rings).toEqual(["prompt:H"]);
    expect(e.stateOf("H")).toBe("finished");
  });

  it("agent-state: answering a blocked agent neither rings nor emits", () => {
    const { e, events, rings, now } = engine();
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "working", at: now() });
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "blocked", at: now() });
    events.length = 0;
    rings.length = 0;
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "idle", at: now() });
    expect(events).toEqual([]);
    expect(rings).toEqual([]);
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "unknown", at: now() });
    expect(e.stateOf("H")).toBe("unknown");
  });

  it("agent-state: the idle heuristic does not ring again for the same quiet screen", () => {
    const { e, rings, advance, jump, now } = engine();
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "working", at: now() });
    e.onBackendEvent({ type: "screen-changed", sessionId: "H" });
    jump(2000);
    e.onBackendEvent({ type: "screen-changed", sessionId: "H" });
    jump(11_000);
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "idle", at: now() });
    expect(rings).toEqual(["prompt:H"]);
    advance(5000);
    expect(rings).toEqual(["prompt:H"]);
  });

  it("ruling R44: a known agent state suppresses tick()'s idle heuristic entirely", () => {
    const { e, events, rings, advance } = engine();
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "working", at: 0 });
    e.onBackendEvent({ type: "screen-changed", sessionId: "H" });
    advance(1000);
    e.onBackendEvent({ type: "screen-changed", sessionId: "H" });
    advance(1000);
    e.onBackendEvent({ type: "screen-changed", sessionId: "H" });
    advance(3000);
    expect(events).toEqual([]);
    // Past idleQuietMs (4000) since the last screen-changed: the plain idle heuristic would fire
    // here (see the "idle path" test above), but this pane's agent state is known, so it must not.
    advance(1500);
    expect(events).toEqual([]);
    expect(rings).toEqual([]);
  });

  it("ruling R44: an 'unknown' agent state (a herdr shell with no agent) still rings idle", () => {
    const { e, events, rings, advance } = engine();
    // Herdr reports "unknown" for every pane that has no agent attached -- that is not a "known"
    // agent state for R44's purposes, so the plain screen-quiet heuristic must still apply to it.
    e.onBackendEvent({ type: "agent-state", sessionId: "H", state: "unknown", at: 0 });
    e.onBackendEvent({ type: "screen-changed", sessionId: "H" });
    advance(1000);
    e.onBackendEvent({ type: "screen-changed", sessionId: "H" });
    advance(1000);
    e.onBackendEvent({ type: "screen-changed", sessionId: "H" });
    advance(3000);
    expect(events).toEqual([]);
    advance(1500);
    expect(events).toEqual(["idle:H::2000"]);
    expect(rings).toEqual(["idle:H"]);
  });

  describe("an agent whose state is read off its screen, such as Codex on iTerm2", () => {
    const busyThenQuiet = (e: EventEngine, advance: (ms: number) => void, id: string) => {
      e.onBackendEvent({ type: "screen-changed", sessionId: id });
      advance(1000);
      e.onBackendEvent({ type: "screen-changed", sessionId: id });
      advance(1000);
      e.onBackendEvent({ type: "screen-changed", sessionId: id });
      advance(6000);
    };

    it("must not ring as quiet while its state is still unknown, as after typing at it", () => {
      const reads = new Set(["iterm2:codex"]);
      const { e, events, rings, advance } = engine((id) => reads.has(id));
      busyThenQuiet(e, advance, "iterm2:codex");
      e.onBackendEvent({
        type: "agent-state",
        sessionId: "iterm2:codex",
        state: "unknown",
        at: 0,
      });
      busyThenQuiet(e, advance, "iterm2:codex");
      expect(events).toEqual([]);
      expect(rings).toEqual([]);
    });

    it("must fire: a plain shell beside it still rings when it goes quiet", () => {
      const reads = new Set(["iterm2:codex"]);
      const { e, rings, advance } = engine((id) => reads.has(id));
      busyThenQuiet(e, advance, "iterm2:codex");
      busyThenQuiet(e, advance, "iterm2:shell");
      expect(rings).toEqual(["idle:iterm2:shell"]);
    });

    it("must fire: once the agent leaves, the shell's own quiet spell rings, not the agent's", () => {
      const reads = new Set(["iterm2:a"]);
      const { e, events, rings, advance } = engine((id) => reads.has(id));
      e.onBackendEvent({ type: "screen-changed", sessionId: "iterm2:a" });
      advance(2000);
      e.onBackendEvent({ type: "screen-changed", sessionId: "iterm2:a" });
      // The agent quits while its pane is still busy: what it drew is no shell's activity.
      advance(1000);
      reads.delete("iterm2:a");
      advance(6000);
      expect(rings).toEqual([]);
      busyThenQuiet(e, advance, "iterm2:a");
      expect(events).toEqual(["idle:iterm2:a::2000"]);
      expect(rings).toEqual(["idle:iterm2:a"]);
    });
  });
});

describe("Notifier", () => {
  it("sends notify and rate-limits per session for 60 s", () => {
    let t = 0;
    const sent: CtrlMessage[] = [];
    const n = new Notifier(
      (m) => sent.push(m),
      createLogger({ stdout: false }),
      () => t,
    );
    expect(n.ring({ sessionId: "S", kind: "prompt", exitCode: 0, durationMs: 15_000 })).toBe(true);
    expect(n.ring({ sessionId: "S", kind: "idle" })).toBe(false);
    expect(n.ring({ sessionId: "T", kind: "idle" })).toBe(true);
    t = 61_000;
    expect(n.ring({ sessionId: "S", kind: "idle" })).toBe(true);
    expect(sent[0]).toEqual({
      type: "notify",
      sessionId: "S",
      kind: "prompt",
      exitCode: 0,
      durationMs: 15_000,
    });
  });

  it("forget() drops rate-limit state, and ring() prunes entries older than 60 s", () => {
    let t = 0;
    const n = new Notifier(
      () => {},
      createLogger({ stdout: false }),
      () => t,
    );
    n.ring({ sessionId: "S", kind: "prompt" });
    n.forget("S");
    expect(n.size).toBe(0);
    // forgetting clears the rate limit immediately, even within the 60 s window
    expect(n.ring({ sessionId: "S", kind: "idle" })).toBe(true);

    n.ring({ sessionId: "T", kind: "idle" });
    n.ring({ sessionId: "U", kind: "idle" });
    expect(n.size).toBe(3);
    t = 61_000;
    // ringing a new session prunes every entry older than 60 s, so the map stays bounded
    n.ring({ sessionId: "V", kind: "idle" });
    expect(n.size).toBe(1);
  });

  it("forwards a blocked ring as a notify with kind blocked", () => {
    const sent: CtrlMessage[] = [];
    const n = new Notifier(
      (m) => sent.push(m),
      createLogger({ stdout: false }),
      () => 0,
    );
    expect(n.ring({ sessionId: "herdr:term_a", kind: "blocked" })).toBe(true);
    expect(sent[0]).toEqual({
      type: "notify",
      sessionId: "herdr:term_a",
      kind: "blocked",
      exitCode: undefined,
      durationMs: undefined,
    });
    // The 60 s per-session limit covers blocked exactly like every other kind.
    expect(n.ring({ sessionId: "herdr:term_a", kind: "blocked" })).toBe(false);
  });
});

describe("EventEngine after the computer sleeps", () => {
  const SLEEP_MS = 9 * 60_000;

  /** Sessions whose screens changed for a while, the last change just before the lid closed. */
  function activeBeforeSleep(n: number) {
    const h = engine();
    const ids = Array.from({ length: n }, (_, i) => `S${i}`);
    for (const id of ids) h.e.onBackendEvent({ type: "screen-changed", sessionId: id });
    h.advance(1000);
    for (const id of ids) h.e.onBackendEvent({ type: "screen-changed", sessionId: id });
    h.advance(1000);
    for (const id of ids) h.e.onBackendEvent({ type: "screen-changed", sessionId: id });
    h.advance(1000);
    return { ...h, ids };
  }

  it("must fire: with steady ticks, a quiet spell after activity still rings", () => {
    const { rings, events, advance } = activeBeforeSleep(3);
    advance(5000);
    expect(rings).toEqual(["idle:S0", "idle:S1", "idle:S2"]);
    expect(events).toEqual(["idle:S0::2000", "idle:S1::2000", "idle:S2::2000"]);
  });

  it("must not fire: the first tick after a sleep rings for none of the sessions active before it", () => {
    const { rings, events, advance, jump } = activeBeforeSleep(14);
    jump(SLEEP_MS);
    advance(1000);
    expect(rings).toEqual([]);
    expect(events).toEqual([]);
    // Nor the ticks after it: the quiet spell across the sleep never rings.
    advance(60_000);
    expect(rings).toEqual([]);
    expect(events).toEqual([]);
  });

  it("must not fire: a redraw on wake, seen before the first tick, does not join the activity before the sleep", () => {
    const { e, rings, ids, advance, jump } = activeBeforeSleep(4);
    jump(SLEEP_MS);
    for (const id of ids) e.onBackendEvent({ type: "screen-changed", sessionId: id });
    advance(60_000);
    expect(rings).toEqual([]);
  });

  it("must fire: activity after the wake that goes quiet rings as usual", () => {
    const { e, rings, events, advance, jump } = activeBeforeSleep(2);
    jump(SLEEP_MS);
    advance(1000);
    e.onBackendEvent({ type: "screen-changed", sessionId: "S1" });
    advance(2000);
    e.onBackendEvent({ type: "screen-changed", sessionId: "S1" });
    advance(5000);
    expect(rings).toEqual(["idle:S1"]);
    expect(events).toEqual(["idle:S1::2000"]);
  });

  it("time asleep is no command's or agent's run time", () => {
    const { e, rings, events, advance, jump, now } = engine();
    advance(1000);
    e.onBackendEvent({ type: "command-start", sessionId: "short", command: "ls", at: now() });
    e.onBackendEvent({ type: "command-start", sessionId: "long", command: "make", at: now() });
    e.onBackendEvent({ type: "agent-state", sessionId: "A", state: "idle", at: now() });
    e.onBackendEvent({ type: "agent-state", sessionId: "A", state: "working", at: now() });
    advance(3000);
    jump(SLEEP_MS);
    advance(1000);
    // A short command and a short agent turn the sleep interrupted finish after the wake: no ring.
    e.onBackendEvent({ type: "command-end", sessionId: "short", exitCode: 0, at: now() });
    e.onBackendEvent({ type: "agent-state", sessionId: "A", state: "done", at: now() });
    expect(rings).toEqual([]);
    // (The second in which the computer went to sleep counts as asleep too.)
    expect(events).toEqual(["prompt:short:0:3000", "prompt:A::3000"]);
    // A long one still rings when it really ends, its time asleep left out.
    advance(10_000);
    e.onBackendEvent({ type: "command-end", sessionId: "long", exitCode: 0, at: now() });
    expect(rings).toEqual(["prompt:long"]);
    expect(events[2]).toBe("prompt:long:0:13000");
  });
});
