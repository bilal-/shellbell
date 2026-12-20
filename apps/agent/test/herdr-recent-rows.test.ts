import { describe, expect, it } from "vitest";
import { HerdrError } from "../src/backends/herdr/client.js";
import { plainText, readRecentRows, TEXT_READ_RETRIES } from "../src/backends/herdr/history.js";

/** One recent read in each format, as Herdr 0.9.5 answers them for an idle agent transcript. */
function herdr(
  ansi: string[],
  text: string[] | Error | ((lines: number) => { rows: string[]; truncated: boolean } | Error),
) {
  const formats: string[] = [];
  const lines: number[] = [];
  const request = async <T>(_method: string, params: Record<string, unknown>): Promise<T> => {
    formats.push(params.format as string);
    let rows = ansi;
    let truncated = false;
    if (params.format === "text") {
      lines.push(params.lines as number);
      const got = typeof text === "function" ? text(params.lines as number) : text;
      if (got instanceof Error) throw got;
      if (Array.isArray(got)) rows = got;
      else ({ rows, truncated } = got);
    }
    return {
      type: "pane_read",
      read: {
        pane_id: "p1",
        source: "recent",
        format: params.format,
        truncated,
        text: rows.join("\n") + (params.format === "text" ? "\n" : ""),
      },
    } as T;
  };
  return { request, formats, lines };
}

/** Herdr 0.9.5's text read of a transcript: only the screen once `lines` passes its top. */
function transcript(rows: string[], screen: string[]) {
  const all = [...rows, ...screen];
  return (lines: number) =>
    lines > all.length
      ? { rows: screen, truncated: false }
      : { rows: all.slice(-lines), truncated: lines < all.length };
}

const read = { paneId: "p1", cols: 20, viewportRows: 4, lines: 10, anchorRows: 2 };

describe("readRecentRows", () => {
  it("keeps styled and wide ANSI rows and takes only the rows above them from text", async () => {
    const h = herdr(
      ["\x1b[1;31m界 red\x1b[0m", "\x1b[32m> \x1b[0m"],
      ["older 1", "older 2", "界 red", "> ", "", ""],
    );
    const got = await readRecentRows(h.request, read);
    expect(got?.textRows).toBe(2);
    expect(got?.rows.map(plainText)).toEqual(["older 1", "older 2", "界 red", ">"]);
    // The screen rows keep their colour; the older rows have none.
    expect(got?.rows[2]?.r[0]).toMatchObject({ b: true, fg: 1 });
    expect(got?.rows[0]?.r.every((run) => run.fg === undefined && !run.b)).toBe(true);
    expect(h.formats).toEqual(["ansi", "text"]);
  });

  it("keeps interior blank rows and drops no more blank tail than the screen could trim", async () => {
    const h = herdr(["a", "", "b"], ["x", "", "a", "", "b", ""]);
    expect(
      (await readRecentRows(h.request, { ...read, anchorRows: 3 }))?.rows.map(plainText),
    ).toEqual(["x", "", "a", "", "b"]);
    // Three extra blank rows but a screen that could trim only one: the rows no longer line up.
    const over = herdr(["a", "b", "c"], ["x", "a", "b", "c", "", "", ""]);
    expect(await readRecentRows(over.request, { ...read, anchorRows: 3 })).toBeNull();
  });

  it("refuses text whose last rows differ from the ANSI rows", async () => {
    const h = herdr(["one", "two"], ["older", "one", "two changed"]);
    expect(await readRecentRows(h.request, read)).toBeNull();
  });

  it("leaves the ANSI rows alone when Herdr has no text read, and passes on other errors", async () => {
    const h = herdr(["one", "two"], new HerdrError("unsupported", "no text"));
    expect((await readRecentRows(h.request, read))?.rows.map(plainText)).toEqual(["one", "two"]);
    const busy = herdr(["one", "two"], new HerdrError("agent_not_idle", "busy"));
    await expect(readRecentRows(busy.request, read)).rejects.toMatchObject({
      code: "agent_not_idle",
    });
  });

  it("reads no text when the ANSI read holds every row asked for or known to exist", async () => {
    const full = herdr(["a", "b", "c"], ["never"]);
    await readRecentRows(full.request, { ...read, lines: 3 });
    const known = herdr(["a", "b", "c"], ["never"]);
    await readRecentRows(known.request, { ...read, expect: 3 });
    expect([...full.formats, ...known.formats]).toEqual(["ansi", "ansi"]);
  });

  it("reads fewer lines when Herdr answers a read past the transcript's top with the screen", async () => {
    const older = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`);
    const h = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const got = await readRecentRows(h.request, { ...read, lines: 1000 });
    expect(h.lines[0]).toBe(1000);
    expect(h.lines.length).toBeLessThanOrEqual(1 + TEXT_READ_RETRIES);
    expect(h.lines.slice(1).every((lines) => lines < 1000)).toBe(true);
    const rows = got!.rows.map(plainText);
    expect(rows.slice(-2)).toEqual(["one", "two"]);
    expect(rows.slice(0, -2)).toEqual(older.slice(older.length - got!.textRows));
    expect(got!.textRows).toBeGreaterThan(older.length - 4);
  });

  it("stops at once when a smaller read returns the whole transcript", async () => {
    // Herdr sometimes answers a read past the top with every row it has (truncated false).
    const h = herdr(["b"], (lines) =>
      lines === 10 ? { rows: ["b"], truncated: false } : { rows: ["a", "b"], truncated: false },
    );
    const got = await readRecentRows(h.request, { ...read, anchorRows: 1 });
    expect(got?.rows.map(plainText)).toEqual(["a", "b"]);
    expect(h.lines).toEqual([10, 5]);
  });

  it("keeps the ANSI rows when no smaller read brings rows above the screen", async () => {
    const h = herdr(["one", "two"], ["one", "two"]);
    const got = await readRecentRows(h.request, { ...read, lines: 1000 });
    expect(got).toEqual({ rows: got!.rows, textRows: 0 });
    expect(got!.rows.map(plainText)).toEqual(["one", "two"]);
    expect(h.lines.length).toBe(1 + TEXT_READ_RETRIES);
  });

  it("refuses a smaller read that no longer ends in the screen's rows", async () => {
    const h = herdr(["one", "two"], (lines) =>
      lines >= 100
        ? { rows: ["one", "two"], truncated: false }
        : { rows: ["x", "one", "moved"], truncated: true },
    );
    expect(await readRecentRows(h.request, { ...read, lines: 1000 })).toBeNull();
  });

  it("starts at a remembered size and reads once while the transcript is unchanged", async () => {
    const older = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`);
    const first = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const found = await readRecentRows(first.request, { ...read, lines: 1000 });
    const hint = found!.hint!;
    expect(hint.lines).toBe(found!.rows.length);
    const again = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const got = await readRecentRows(again.request, { ...read, lines: 1000, hint });
    expect(again.lines).toEqual([hint.lines]);
    expect(got?.rows.map(plainText)).toEqual(found!.rows.map(plainText));
    expect(got?.hint).toEqual(hint);
  });

  it("grows from a remembered size after new rows, and searches down after a shrink", async () => {
    const older = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`);
    const hint = { lines: 250, head: "stale" };
    const grown = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const got = await readRecentRows(grown.request, { ...read, lines: 1000, hint });
    // 302 rows: 250 works, 250 + 64 passes the top, then the gap is halved.
    expect(grown.lines.slice(0, 3)).toEqual([250, 314, 282]);
    expect(got!.textRows).toBeGreaterThan(older.length - 4);
    const shrunk = herdr(["one", "two"], transcript(older.slice(-100), ["one", "two"]));
    const less = await readRecentRows(shrunk.request, { ...read, lines: 1000, hint });
    expect(shrunk.lines[0]).toBe(250);
    expect(shrunk.lines.slice(1).every((lines) => lines < 250)).toBe(true);
    expect(less!.textRows).toBeGreaterThan(100 - 4);
  });
});
