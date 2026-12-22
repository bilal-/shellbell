import { expect, it } from "vitest";
import {
  age,
  agentRows,
  agentSessions,
  agentStateLabel,
  settleOrder,
  waitingCount,
} from "../src/util/agents-view";

const session = (id: string, extra: object) =>
  ({ id, title: id, state: "running", agent: { kind: "claude" }, ...extra }) as never;

it("keeps an older computer's state words, which it can't qualify", () => {
  const older = session("a", { state: "blocked" });
  expect(agentStateLabel(older, false, 0)).toBe("waiting for you");
  expect(waitingCount([older], false)).toBe(1);
  // A newer computer that doesn't vouch for the agent's state leaves it unknown.
  expect(agentStateLabel(older, true, 0)).toBe("state unknown");
  expect(waitingCount([older], true)).toBe(0);
});

it("sorts by state, then recent activity, then project and ID, so the order is stable", () => {
  const reported = { kind: "claude", reportsState: true };
  const list = [
    session("idle", { state: "finished", agent: reported, activeAt: 9 }),
    session("old", { agent: reported, activeAt: 1 }),
    session("none", { agent: reported, project: "b" }),
    session("none2", { agent: reported, project: "a" }),
    session("new", { agent: reported, activeAt: 5 }),
    session("wait", { state: "blocked", agent: reported }),
    session("plain", { agent: undefined }),
  ];
  expect(agentSessions(list, true).map((s: { id: string }) => s.id)).toEqual([
    "wait",
    "new",
    "old",
    "none2",
    "none",
    "idle",
  ]);
});

it("says how long ago in the shortest words", () => {
  expect(
    [0, 59_000, 60_000, 3_599_000, 3_600_000, 47 * 3_600_000, 48 * 3_600_000].map(age),
  ).toEqual(["now", "now", "1m", "59m", "1h", "47h", "2d"]);
});

it("holds shown rows still: a new agent joins at the end and a removed one leaves", () => {
  // A then B shown; C arrives sorted between them, then ranks change.
  let shown = settleOrder(["A", "B"], ["A", "C", "B"]);
  expect(shown).toEqual(["A", "B", "C"]);
  shown = settleOrder(shown, ["C", "B", "A"]);
  expect(shown).toEqual(["A", "B", "C"]);
  // A row that leaves goes at once.
  expect(settleOrder(shown, ["C", "B"])).toEqual(["B", "C"]);
  // Must not fire: nothing changed keeps the order as it is.
  expect(settleOrder(["A", "B"], ["A", "B"])).toEqual(["A", "B"]);
});

it("keeps the header's word for a state with no Agents phase, and marks unvouched states", () => {
  const editing = session("e", { state: "editing" });
  expect(agentStateLabel(editing, false, 0)).toBe("editing");
  expect(agentStateLabel(session("x", { state: "running" }), true, 0)).toBe("state unknown");
});

it("works out each row once: label, tone, place for repeated work and dimming", () => {
  const reported = { kind: "claude", task: "Fix", reportsState: true };
  const rows = agentRows(
    [
      session("a", { state: "blocked", agent: reported, project: "app", stateSince: 0 }),
      session("b", { agent: reported, project: "app", activeAt: 0 }),
      session("c", { agent: { ...reported, task: "Other" }, project: "app" }),
    ],
    {
      reportsStates: true,
      now: 3 * 60 * 60 * 1000,
      placeOf: (s: { id: string }) => `ws-${s.id}`,
    },
  );
  expect(rows.map((r) => [r.label, r.tone, r.place, r.dim])).toEqual([
    ["waiting for you · 3h", "alert", "ws-a", false],
    ["working", "active", "ws-b", true],
    ["working", "active", undefined, false],
  ]);
});
