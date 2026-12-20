import { describe, expect, it } from "vitest";
import { HerdrError } from "../src/backends/herdr/client.js";
import { plainText, readRecentRows } from "../src/backends/herdr/history.js";

/** One recent read in each format, as Herdr 0.9.5 answers them for an idle agent transcript. */
function herdr(ansi: string[], text: string[] | Error) {
  const formats: string[] = [];
  const request = async <T>(_method: string, params: Record<string, unknown>): Promise<T> => {
    formats.push(params.format as string);
    if (params.format === "text" && text instanceof Error) throw text;
    const rows = params.format === "text" ? (text as string[]) : ansi;
    return {
      type: "pane_read",
      read: {
        pane_id: "p1",
        source: "recent",
        format: params.format,
        truncated: false,
        text: rows.join("\n") + (params.format === "text" ? "\n" : ""),
      },
    } as T;
  };
  return { request, formats };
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
});
