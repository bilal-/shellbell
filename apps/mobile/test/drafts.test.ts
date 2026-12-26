import { beforeEach, expect, it } from "vitest";
import { DRAFTS_MAX, draftKey, useDrafts } from "../src/store/drafts";

const drafts = () => useDrafts.getState();
const keys = () => Object.keys(drafts().entries);
beforeEach(() => useDrafts.setState({ entries: {} }));

it("forgets drafts of sessions that ended and of an unpaired computer, and no others", () => {
  for (const [fp, id] of [
    ["f1", "a"],
    ["f1", "b"],
    ["f2", "a"],
  ] as const)
    drafts().keep(fp, id, { text: "x" });
  drafts().pruneSessions("f1", [{ id: "b" }]);
  expect(keys()).toEqual([draftKey("f1", "b"), draftKey("f2", "a")]);
  drafts().forgetComputer("f1");
  expect(keys()).toEqual([draftKey("f2", "a")]);
});

it("keeps a bounded number, the newest", () => {
  for (let i = 0; i <= DRAFTS_MAX; i++) drafts().keep("f", `s${i}`, { text: "x" });
  expect(keys()).toHaveLength(DRAFTS_MAX);
  expect(keys()).not.toContain(draftKey("f", "s0"));
});

it("settles only the request that sent the text now kept", () => {
  drafts().keep("f", "s", { text: "make", sentAs: "r1" });
  drafts().settle("f", "s", "other", true);
  expect(drafts().entries[draftKey("f", "s")]?.text).toBe("make");
  drafts().settle("f", "s", "r1", false);
  expect(drafts().entries[draftKey("f", "s")]).toEqual({ text: "make" });
  drafts().settle("f", "s", "r1", true);
  expect(keys()).toHaveLength(1);
});
