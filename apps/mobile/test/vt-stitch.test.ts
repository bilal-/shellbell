import { VT_CONTINUATION_PREAMBLE } from "@shellbell/protocol";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal } from "@xterm/headless";
import { afterEach, describe, expect, it } from "vitest";
import { restoreVtHistory, writeVt } from "../src/terminal/vt-checkpoint";
import {
  findStitch,
  keepScrollback,
  planStitch,
  STITCH_GAP_LABEL,
  stitchedRow,
  stitchVtHistory,
} from "../src/terminal/vt-stitch";

const encoder = new TextEncoder();
const numbered = (prefix: string, from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `${prefix} ${from + i}`);
const terminals: Terminal[] = [];
afterEach(() => {
  for (const term of terminals.splice(0)) term.dispose();
});
function terminal(cols = 40, rows = 4) {
  const term = new Terminal({ cols, rows, scrollback: 10000, allowProposedApi: true });
  terminals.push(term);
  const serializer = new SerializeAddon();
  term.loadAddon(serializer as unknown as Parameters<Terminal["loadAddon"]>[0]);
  return { term, serializer };
}
const history = (rows: readonly string[]) => ({
  data: encoder.encode(rows.join("\r\n")),
  rows: rows.length,
  dropped: false,
});
const normal = (term: Terminal) =>
  Array.from({ length: term.buffer.normal.length }, (_, i) =>
    term.buffer.normal.getLine(i)!.translateToString(true),
  ).filter((line) => line !== "");

describe("Herdr idle stitch matching", () => {
  it("finds where the replacement begins in the old rows", () => {
    expect(findStitch(numbered("row", 0, 50), numbered("row", 20, 70))).toEqual({
      at: 20,
      offset: 0,
    });
  });

  it("compares rows trimmed on the right and skips leading blank replacement rows", () => {
    const old = numbered("row", 0, 30).map((row) => `${row}   `);
    expect(findStitch(old, ["", "  ", ...numbered("row", 10, 30)])).toEqual({ at: 10, offset: 2 });
  });

  it("chooses the newest of repeated identical blocks", () => {
    const block = numbered("same", 0, 8);
    const old = [...block, "x", ...block, "y", ...block, "z"];
    expect(findStitch(old, [...block, "new"])?.at).toBe(18);
  });

  it("requires eight matching rows", () => {
    expect(findStitch(numbered("row", 0, 50), numbered("row", 43, 50))).toBeNull();
    expect(findStitch(numbered("row", 0, 50), numbered("row", 42, 50))).toEqual({
      at: 42,
      offset: 0,
    });
    // A match must sit entirely inside the old rows.
    expect(findStitch(numbered("row", 0, 50), numbered("row", 45, 60))).toBeNull();
  });

  it("requires sixteen non-space characters across the matched rows", () => {
    const sparse = ["a", "b", "c", "d", "e", "f", "g", "h"];
    expect(findStitch([...sparse, ...sparse], sparse)).toBeNull();
    const dense = [...sparse, "ijklmnop"];
    // Short rows extend the probe until it carries enough text.
    expect(findStitch(["q", ...dense, "r"], dense)).toEqual({ at: 1, offset: 0 });
    expect(findStitch(["q", ...sparse, "other"], dense)).toBeNull();
  });

  it("does not match a single shared row or an all-blank replacement", () => {
    expect(findStitch(numbered("old", 0, 20), ["old 5", ...numbered("new", 0, 20)])).toBeNull();
    expect(findStitch(numbered("old", 0, 20), ["", "", ""])).toBeNull();
  });

  it("plans a gap when nothing matches and drops blank rows the replacement repeats", () => {
    expect(planStitch(numbered("old", 0, 10), numbered("new", 0, 10))).toEqual({
      to: 10,
      gap: true,
      match: null,
    });
    expect(planStitch([], numbered("new", 0, 10)).gap).toBe(false);
    const old = [...numbered("top", 0, 3), "", "", ...numbered("row", 0, 10)];
    expect(planStitch(old, ["", "", "", ...numbered("row", 0, 10)])).toMatchObject({
      to: 3,
      match: { at: 5, offset: 3 },
    });
  });

  it("drops the old screen rows when nothing matches", () => {
    const old = [...numbered("history", 0, 6), ...numbered("screen", 0, 4)];
    expect(planStitch(old, numbered("new", 0, 10), 6)).toEqual({ to: 6, gap: true, match: null });
    expect(planStitch(old, numbered("new", 0, 10), 0)).toEqual({ to: 0, gap: false, match: null });
  });

  it("maps a reading row through the kept prefix and into the replacement", () => {
    const plan = { to: 30, gap: false, match: { at: 32, offset: 2 } };
    expect(stitchedRow(4, plan, 5, 25)).toBe(0);
    expect(stitchedRow(5, plan, 5, 25)).toBe(0);
    expect(stitchedRow(29, plan, 5, 25)).toBe(24);
    expect(stitchedRow(30, plan, 5, 25)).toBe(25);
    expect(stitchedRow(40, plan, 5, 25)).toBe(25 + 2 + 8);
  });
});

describe("stitched seed bytes", () => {
  it("replaces only a leading full reset with the scrollback-keeping preamble", () => {
    const kept = new TextDecoder().decode(keepScrollback(encoder.encode("\x1bcrows\x1bc")));
    expect(kept.startsWith(VT_CONTINUATION_PREAMBLE)).toBe(true);
    expect(kept.slice(VT_CONTINUATION_PREAMBLE.length)).toBe("rows\x1bc");
    const plain = encoder.encode(`${VT_CONTINUATION_PREAMBLE}rows`);
    expect(keepScrollback(plain)).toEqual(plain);
  });
});

describe("stitched history budgets", () => {
  it("keeps the old rows above a dim gap divider", async () => {
    const { term, serializer } = terminal();
    const old = history(numbered("old", 0, 12));
    const plan = { to: 12, gap: true, match: null };
    const result = await stitchVtHistory(term, serializer, old, plan, 40, 4, 1 << 20, 100);
    expect(result).toMatchObject({ start: 0, history: { rows: 13, dropped: false, gap: true } });
    await restoreVtHistory(term, result.history, 40, 4);
    expect(normal(term)).toEqual([...numbered("old", 0, 12), STITCH_GAP_LABEL.slice(0, 40)]);
    expect(term.buffer.normal.getLine(12)!.getCell(0)!.isDim()).toBeTruthy();
  });

  it("puts the divider right after the kept rows, before the dropped old screen", async () => {
    const { term, serializer } = terminal();
    const old = history([...numbered("old", 0, 6), "", "", ...numbered("screen", 0, 3), ""]);
    const plan = { to: 8, gap: true, match: null };
    const result = await stitchVtHistory(term, serializer, old, plan, 40, 4, 1 << 20, 100, "[gap]");
    expect(result.history.rows).toBe(9);
    await restoreVtHistory(term, result.history, 40, 4);
    const rows = Array.from({ length: 9 }, (_, i) =>
      term.buffer.normal.getLine(i)!.translateToString(true),
    );
    expect(rows).toEqual([...numbered("old", 0, 6), "", "", "[gap]"]);
  });

  it("drops the oldest kept rows first to fit the row budget", async () => {
    const { term, serializer } = terminal();
    const old = history(numbered("old", 0, 40));
    const plan = { to: 30, gap: false, match: { at: 30, offset: 0 } };
    const result = await stitchVtHistory(term, serializer, old, plan, 40, 4, 1 << 20, 10);
    expect(result).toMatchObject({ start: 20, history: { rows: 10, dropped: true } });
    await restoreVtHistory(term, result.history, 40, 4);
    expect(normal(term)).toEqual(numbered("old", 20, 30));
  });

  it("drops the oldest kept rows first to fit the byte budget", async () => {
    const { term, serializer } = terminal();
    const old = history(numbered("old", 0, 100));
    const plan = { to: 100, gap: true, match: null };
    const result = await stitchVtHistory(term, serializer, old, plan, 40, 4, 200, 10_000);
    expect(result.history.data.byteLength).toBeLessThanOrEqual(200);
    expect(result.history.dropped).toBe(true);
    expect(result.start).toBeGreaterThan(80);
    await restoreVtHistory(term, result.history, 40, 4);
    expect(normal(term)).toEqual([
      ...numbered("old", result.start, 100),
      STITCH_GAP_LABEL.slice(0, 40),
    ]);
  });

  it("keeps nothing when no budget is left, and nothing is lost on a match at the top", async () => {
    const { term, serializer } = terminal();
    const old = history(numbered("old", 0, 20));
    const gap = await stitchVtHistory(
      term,
      serializer,
      old,
      { to: 20, gap: true, match: null },
      40,
      4,
      0,
      100,
    );
    expect(gap.history).toMatchObject({ rows: 0, dropped: true });
    const top = await stitchVtHistory(
      term,
      serializer,
      old,
      { to: 0, gap: false, match: { at: 0, offset: 0 } },
      40,
      4,
      1 << 20,
      100,
    );
    expect(top.history).toMatchObject({ rows: 0, dropped: false });
  });

  it("serializes styled rows that restore identically", async () => {
    const { term, serializer } = terminal();
    await writeVt(
      term,
      encoder.encode("\x1b[31mred\x1b[0m\r\nplain\r\n\x1b[1mbold\x1b[0m\r\n1\r\n2\r\n3\r\n4"),
    );
    const old = {
      data: encoder.encode(
        serializer.serialize({
          range: { start: 0, end: 2 },
          excludeModes: true,
          excludeAltBuffer: true,
        }),
      ),
      rows: 3,
      dropped: false,
    };
    const result = await stitchVtHistory(
      term,
      serializer,
      old,
      { to: 2, gap: false, match: { at: 2, offset: 0 } },
      40,
      4,
      1 << 20,
      100,
    );
    await restoreVtHistory(term, result.history, 40, 4);
    expect(normal(term)).toEqual(["red", "plain"]);
    expect(term.buffer.normal.getLine(0)!.getCell(0)!.getFgColor()).toBe(1);
  });
});
