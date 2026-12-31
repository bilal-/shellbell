import { describe, expect, it } from "vitest";
import { newArrivals, noteArrivals } from "../src/conversation/arrivals";
import type { ConversationRow } from "../src/conversation/conversation-rows";

const rows = (...keys: string[]) =>
  keys.map((key) => ({ key, kind: "assistant" })) as unknown as ConversationRow[];
const at = (now: number, away = false) => ({ now, away, risesFor: 400 });

describe("rows that arrive live", () => {
  it("counts neither the first page nor an older page as arrivals", () => {
    const track = newArrivals();
    noteArrivals(track, rows("b", "a"), at(0, true));
    expect([...track.at.keys()]).toEqual([]);
    // Older rows load at the far end of a newest-first list.
    noteArrivals(track, rows("b", "a", "z", "y"), at(10, true));
    expect([...track.at.keys()]).toEqual([]);
    expect(track.unseen).toBe(0);
  });

  it("counts rows that arrive under an updated checklist, which moves to the newest end", () => {
    const list = { key: "checklist", kind: "checklist" } as unknown as ConversationRow;
    const track = newArrivals();
    noteArrivals(track, [list, ...rows("a")], at(0));
    // The agent works on and ticks an item off: the same checklist row, now after the new rows.
    noteArrivals(track, [list, ...rows("c", "b", "a")], at(100, true));
    expect(track.unseen).toBe(2);
    expect([...track.at.keys()]).toEqual(["c", "b"]);
    // A chat that so far held only its checklist counts what comes after it.
    const bare = newArrivals();
    noteArrivals(bare, [list], at(0));
    noteArrivals(bare, [...rows("a"), list], at(100, true));
    expect(bare.unseen).toBe(1);
    // An older page still isn't an arrival with a checklist at the newest end.
    noteArrivals(track, [list, ...rows("c", "b", "a", "z")], at(200, true));
    expect(track.unseen).toBe(2);
  });

  it("notes a new row at the newest end, and counts it only while scrolled away", () => {
    const track = newArrivals();
    noteArrivals(track, rows("a"), at(0));
    noteArrivals(track, rows("b", "a"), at(100));
    expect(track.at.get("b")).toBe(100);
    expect(track.unseen).toBe(0);
    noteArrivals(track, rows("c", "b", "a"), at(200, true));
    expect(track.unseen).toBe(1);
    // Past the moment it rises for, its time is forgotten.
    noteArrivals(track, rows("d", "c", "b", "a"), at(550, true));
    expect([...track.at.keys()]).toEqual(["c", "d"]);
    expect(track.unseen).toBe(2);
  });

  it("does nothing for the same rows again", () => {
    const track = newArrivals();
    const same = rows("a");
    noteArrivals(track, same, at(0));
    noteArrivals(track, same, at(9_999, true));
    expect(track.unseen).toBe(0);
  });

  it("treats a row dropped from the top that loads again as older, not new", () => {
    const track = newArrivals();
    noteArrivals(track, rows("c", "b", "a"), at(0));
    noteArrivals(track, rows("c", "b"), at(10));
    noteArrivals(track, rows("c", "b", "a"), at(20, true));
    expect(track.at.has("a")).toBe(false);
    expect(track.unseen).toBe(0);
  });
});
