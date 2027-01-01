import type { ConversationWireEntry } from "@shellbell/protocol";
import { describe, expect, it } from "vitest";
import { newArrivals, noteArrivals } from "../src/conversation/arrivals";
import { type ConversationRow, conversationRows } from "../src/conversation/conversation-rows";

const rows = (...keys: string[]) =>
  keys.map((key) => ({
    key,
    kind: "assistant",
    entry: { id: key },
  })) as unknown as ConversationRow[];
/** Notes rows, newest first, each showing the one entry it is named for, in that order. */
const note = (
  track: ReturnType<typeof newArrivals>,
  newestFirst: ConversationRow[],
  options: Parameters<typeof noteArrivals>[3],
) =>
  noteArrivals(
    track,
    newestFirst,
    newestFirst.map((row) => (row as { entry: { id: string } }).entry).reverse(),
    options,
  );
const at = (now: number, away = false) => ({ now, away, risesFor: 400 });

describe("rows that arrive live", () => {
  it("counts neither the first page nor an older page as arrivals", () => {
    const track = newArrivals();
    note(track, rows("b", "a"), at(0, true));
    expect([...track.at.keys()]).toEqual([]);
    // Older rows load at the far end of a newest-first list.
    note(track, rows("b", "a", "z", "y"), at(10, true));
    expect([...track.at.keys()]).toEqual([]);
    expect(track.unseen).toBe(0);
  });

  it("counts rows that arrive under an updated checklist, which moves to the newest end", () => {
    // One row with one key, showing whichever update of the list is the newest.
    const list = (update: string) =>
      ({
        key: "checklist",
        kind: "checklist",
        entry: { id: update },
      }) as unknown as ConversationRow;
    const ids = (...all: string[]) => all.map((id) => ({ id }));
    const track = newArrivals();
    noteArrivals(track, [list("l1"), ...rows("a")], ids("a", "l1"), at(0));
    // The agent works on and ticks an item off: the same checklist row, now after the new rows.
    const worked = [list("l2"), ...rows("c", "b", "a")];
    noteArrivals(track, worked, ids("a", "l1", "b", "c", "l2"), at(100, true));
    expect(track.unseen).toBe(2);
    expect([...track.at.keys()]).toEqual(["c", "b"]);
    // A chat that so far held only its checklist counts what comes after it.
    const bare = newArrivals();
    noteArrivals(bare, [list("l1")], ids("l1"), at(0));
    noteArrivals(bare, [...rows("a"), list("l1")], ids("l1", "a"), at(100, true));
    expect(bare.unseen).toBe(1);
    // A reply and an update of the list after it, in one go: the reply counts though the list,
    // all that was seen before, is still the newest row.
    const both = newArrivals();
    noteArrivals(both, [list("l1")], ids("l1"), at(0));
    noteArrivals(both, [list("l2"), ...rows("a")], ids("l1", "a", "l2"), at(100, true));
    expect(both.unseen).toBe(1);
    // An older page still isn't an arrival with a checklist at the newest end.
    const older = [list("l2"), ...rows("c", "b", "a", "z")];
    noteArrivals(track, older, ids("z", "a", "l1", "b", "c", "l2"), at(200, true));
    expect(track.unseen).toBe(2);
  });

  it("doesn't count words an older page brings in above a result already shown", () => {
    const entry = (id: string, kind: ConversationWireEntry["kind"], link?: string) =>
      ({ id, kind, text: id, ...(link && { link }) }) as ConversationWireEntry;
    const shown = (entries: ConversationWireEntry[], last?: ConversationRow[]) => {
      const built = conversationRows(entries, last);
      return { built, entries, rows: [...built].reverse() };
    };
    // The newest page holds only a result; the call it answers is on the page before.
    const result = entry("3", "tool-result", "linkAAAAAAAA");
    const first = shown([result]);
    const track = newArrivals();
    noteArrivals(track, first.rows, first.entries, at(0, true));
    // That page brings the call and what the agent said after it. The result goes under its
    // call, so the agent's words now sit below it in the chat, though they came before it.
    const call = entry("1", "tool-call", "linkAAAAAAAA");
    const older = shown([call, entry("2", "assistant"), result], first.built);
    expect(older.rows.map((row) => row.kind)).toEqual(["assistant", "work"]);
    noteArrivals(track, older.rows, older.entries, at(10, true));
    expect(track.unseen).toBe(0);
    expect([...track.at.keys()]).toEqual([]);
    // What the agent says next still counts.
    const next = shown([...older.entries, entry("4", "assistant")], older.built);
    noteArrivals(track, next.rows, next.entries, at(20, true));
    expect(track.unseen).toBe(1);
    expect([...track.at.keys()]).toEqual(["4"]);
  });

  it("counts what follows words a reconnect brought back under another id", () => {
    const track = newArrivals();
    note(track, rows("b", "a"), at(0, true));
    // The agent's last words come again as another entry, and the owner's next message after.
    note(track, rows("c", "b2", "a"), at(10, true));
    expect(track.unseen).toBe(2);
  });

  it("doesn't count the row that stands for messages still loading", () => {
    const track = newArrivals();
    note(track, rows("b", "a"), at(0, true));
    // Back after a while: two new messages, further on than the rows kept reach.
    note(track, rows("z", "y", "loading-between", "b", "a"), at(10, true));
    expect(track.unseen).toBe(2);
    // The messages between, once loaded, were said before the newest ones.
    note(track, rows("z", "y", "d", "c", "b", "a"), at(20, true));
    expect(track.unseen).toBe(2);
  });

  it("doesn't take that row for a message still here from before", () => {
    const track = newArrivals();
    note(track, rows("z", "y", "loading-between", "b", "a"), at(0, true));
    // Much later, with none of those kept: the same marker stands between other messages.
    note(track, rows("q2", "q1", "loading-between", "p2", "p1"), at(10, true));
    expect(track.unseen).toBe(0);
  });

  it("counts nothing when nothing noted before is left", () => {
    const track = newArrivals();
    note(track, rows("b", "a"), at(0, true));
    // The chat starts over: none of this can be told from an older page.
    note(track, rows("y", "x"), at(10, true));
    expect(track.unseen).toBe(0);
    note(track, rows("z", "y", "x"), at(20, true));
    expect(track.unseen).toBe(1);
  });

  it("notes a new row at the newest end, and counts it only while scrolled away", () => {
    const track = newArrivals();
    note(track, rows("a"), at(0));
    note(track, rows("b", "a"), at(100));
    expect(track.at.get("b")).toBe(100);
    expect(track.unseen).toBe(0);
    note(track, rows("c", "b", "a"), at(200, true));
    expect(track.unseen).toBe(1);
    // Past the moment it rises for, its time is forgotten.
    note(track, rows("d", "c", "b", "a"), at(550, true));
    expect([...track.at.keys()]).toEqual(["c", "d"]);
    expect(track.unseen).toBe(2);
  });

  it("does nothing for the same rows again", () => {
    const track = newArrivals();
    const same = rows("a");
    note(track, same, at(0));
    note(track, same, at(9_999, true));
    expect(track.unseen).toBe(0);
  });

  it("treats a row dropped from the top that loads again as older, not new", () => {
    const track = newArrivals();
    note(track, rows("c", "b", "a"), at(0));
    note(track, rows("c", "b"), at(10));
    note(track, rows("c", "b", "a"), at(20, true));
    expect(track.at.has("a")).toBe(false);
    expect(track.unseen).toBe(0);
  });
});
