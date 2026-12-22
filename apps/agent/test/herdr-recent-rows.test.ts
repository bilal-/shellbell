import { describe, expect, it } from "vitest";
import { HerdrError } from "../src/backends/herdr/client.js";
import {
  FIRST_TEXT_LINES,
  keepShownRows,
  plainText,
  readRecentRows,
  TEXT_READ_RETRIES,
  TranscriptReads,
} from "../src/backends/herdr/history.js";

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
    // It grows from a moderate first read rather than asking for 1000 rows first.
    expect(h.lines[0]).toBe(FIRST_TEXT_LINES);
    expect(h.lines.length).toBeLessThanOrEqual(1 + TEXT_READ_RETRIES);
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
    expect(got).toEqual({ rows: got!.rows, textRows: 0, complete: false });
    expect(got!.rows.map(plainText)).toEqual(["one", "two"]);
    expect(h.lines.length).toBeLessThanOrEqual(1 + TEXT_READ_RETRIES);
  });

  it("refuses a smaller read that no longer ends in the screen's rows", async () => {
    const h = herdr(["one", "two"], (lines) =>
      lines >= 100
        ? { rows: ["one", "two"], truncated: false }
        : { rows: ["x", "one", "moved"], truncated: true },
    );
    expect(await readRecentRows(h.request, { ...read, lines: 1000 })).toBeNull();
  });

  it("starts at a remembered size: finishes an unfinished search, then reads once", async () => {
    const older = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`);
    const all = older.length + 2;
    // A search a seed's budget cut short at 250 rows, below an untried top.
    const unfinished = {
      lines: 250,
      head: older.slice(52, 68).join("\n"),
      fails: 1001,
      exact: false,
      cap: 1000,
    };
    const again = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const finished = await readRecentRows(again.request, {
      ...read,
      lines: 1000,
      hint: unfinished,
    });
    expect(again.lines[0]).toBe(250);
    expect(again.lines.slice(1).every((n) => n > 250)).toBe(true);
    expect(finished!.rows.map(plainText)).toEqual([...older, "one", "two"]);
    expect(finished!.hint).toMatchObject({ lines: all, exact: true, cap: 1000 });
    const third = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const got = await readRecentRows(third.request, {
      ...read,
      lines: 1000,
      hint: finished!.hint!,
    });
    expect(third.lines).toEqual([all]);
    expect(got?.rows.map(plainText)).toEqual(finished!.rows.map(plainText));
    // An explicit refresh checks an exact size again: one a contended read left too small.
    const small = {
      lines: 250,
      head: older.slice(52, 68).join("\n"),
      fails: 251,
      exact: true,
      cap: 1000,
    };
    const trusted = herdr(["one", "two"], transcript(older, ["one", "two"]));
    await readRecentRows(trusted.request, { ...read, lines: 1000, hint: small });
    expect(trusted.lines).toEqual([250]);
    const refresh = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const rechecked = await readRecentRows(refresh.request, {
      ...read,
      lines: 1000,
      hint: small,
      recheck: true,
    });
    expect(rechecked!.textRows).toBeGreaterThan(250);
    expect(refresh.lines.length).toBeGreaterThan(1);
  });

  it("stops starting reads at the budget's deadline and leaves the hint inexact", async () => {
    const older = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`);
    let clock = 0;
    const h = herdr(["one", "two"], (lines) => {
      clock += 900;
      return transcript(older, ["one", "two"])(lines);
    });
    const got = await readRecentRows(h.request, {
      ...read,
      lines: 1000,
      budget: { now: () => clock, deadline: 3_000 },
    });
    // 256 works, 320 fails, 288 works; a fourth read would end at 3600 ms.
    expect(h.lines).toEqual([256, 320, 288]);
    expect(got!.textRows).toBe(286);
    expect(got!.hint).toMatchObject({ lines: 288, fails: 320, exact: false, cap: 1000 });
    const stopped = herdr(["one", "two"], transcript(older, ["one", "two"]));
    await readRecentRows(stopped.request, {
      ...read,
      lines: 1000,
      budget: { now: () => 0, deadline: 10_000, stopped: () => true },
    });
    expect(stopped.lines).toEqual([]);
  });

  it("queues reads of one terminal behind each other", async () => {
    const reads = new TranscriptReads();
    const order: string[] = [];
    const slow = (name: string, ms: number) => async () => {
      order.push(`${name} start`);
      await new Promise((resolve) => setTimeout(resolve, ms));
      order.push(`${name} end`);
      return name;
    };
    const results = await Promise.all([
      reads.exclusive("t1", slow("a", 20)),
      reads.exclusive("t1", slow("b", 1)),
      reads.exclusive("t2", slow("c", 1)),
    ]);
    expect(results).toEqual(["a", "b", "c"]);
    expect(order.indexOf("b start")).toBeGreaterThan(order.indexOf("a end"));
    expect(order.indexOf("c start")).toBeLessThan(order.indexOf("a end"));
    const failing = reads.exclusive("t1", () => Promise.reject(new Error("x")));
    await expect(failing).rejects.toThrow("x");
    await expect(reads.exclusive("t1", async () => "after")).resolves.toBe("after");
  });

  it("grows from a remembered size after new rows, and searches down after a shrink", async () => {
    const older = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`);
    const hint = { lines: 250, head: "stale", fails: 251, exact: true, cap: 1000 };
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

  it("reads a remembered size equal to the request first, so the next seed keeps every row", async () => {
    // A transcript longer than the request: a full search ends at the request's 1,000 rows.
    const older = Array.from({ length: 1500 }, (_, i) => `row ${i + 1}`);
    const first = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const found = await readRecentRows(first.request, { ...read, lines: 1000 });
    expect(found!.rows).toHaveLength(1000);
    expect(found!.hint).toMatchObject({ lines: 1000, exact: true, cap: 1000 });
    // The next seed, with the same transcript and a 3 s budget of 0.9 s reads.
    let clock = 0;
    const next = herdr(["one", "two"], (lines) => {
      clock += 900;
      return transcript(older, ["one", "two"])(lines);
    });
    const got = await readRecentRows(next.request, {
      ...read,
      lines: 1000,
      hint: found!.hint!,
      budget: { now: () => clock, deadline: 3_000 },
    });
    expect(next.lines).toEqual([1000]);
    expect(got!.rows.map(plainText)).toEqual(found!.rows.map(plainText));
  });

  it("keeps the rows a seed already validated when a larger read is unusable", async () => {
    // A row far up holds a control character: any text read that reaches it is refused.
    const older = Array.from({ length: 400 }, (_, i) => (i === 100 ? "bell \x07" : `row ${i + 1}`));
    const h = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const got = await readRecentRows(h.request, { ...read, lines: 1000 });
    expect(h.lines.slice(0, 2)).toEqual([256, 320]);
    // The search carries on below the unusable size: every row under the bad one.
    expect(got!.textRows).toBeGreaterThanOrEqual(254);
    expect(got!.rows.map(plainText)).toEqual([...older.slice(-got!.textRows), "one", "two"]);
    expect(got!.textRows).toBeGreaterThan(older.length - 101 - 6);
    expect(got!.hint!.fails).toBeLessThan(320);
    // A remembered size that has since become unusable searches below it, not the screen alone.
    const stale = { lines: 1000, head: "stale", fails: 1001, exact: true, cap: 1000 };
    const again = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const below = await readRecentRows(again.request, { ...read, lines: 1000, hint: stale });
    expect(again.lines[0]).toBe(1000);
    expect(below!.textRows).toBeGreaterThan(older.length - 101 - 6);
  });

  it("reads the one row above a tall screen with the usual 1,000-row cap", async () => {
    const screen = Array.from({ length: 128 }, (_, i) => `screen ${i + 1}`);
    const h = herdr(screen, transcript(["above"], screen));
    const got = await readRecentRows(h.request, {
      ...read,
      viewportRows: 128,
      lines: 1000,
      anchorRows: 128,
    });
    expect(got!.rows.map(plainText)).toEqual(["above", ...screen]);
  });

  it("grows past a read that fell inside the screen's blank tail", async () => {
    // A 48-row screen with two rows of content: a text read keeps the 46 blank rows below them.
    const older = Array.from({ length: 12 }, (_, i) => `row ${i + 1}`);
    const screen = ["one", "two", ...Array<string>(46).fill("")];
    const all = [...older, ...screen];
    const h = herdr(["one", "two"], (lines) =>
      lines > all.length
        ? { rows: screen, truncated: false }
        : { rows: all.slice(-lines), truncated: lines < all.length },
    );
    const got = await readRecentRows(h.request, {
      ...read,
      viewportRows: 48,
      lines: 1000,
      anchorRows: 2,
    });
    expect(got!.rows.map(plainText)).toEqual([...older, "one", "two"]);
  });

  it("reads the whole request first when the remembered size is larger", async () => {
    // A size a background refinement found with a taller cap than this seed's.
    const older = Array.from({ length: 600 }, (_, i) => `row ${i + 1}`);
    const hint = {
      lines: 548,
      head: older.slice(600 - 546, 600 - 530).join("\n"),
      fails: 549,
      exact: true,
      cap: 548,
    };
    const h = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const got = await readRecentRows(h.request, { ...read, lines: 502, hint });
    expect(h.lines).toEqual([502]);
    expect(got!.textRows).toBe(500);
  });

  it("does not take an earlier request's cap for a failed read", async () => {
    const older = Array.from({ length: 1500 }, (_, i) => `row ${i + 1}`);
    // An unfinished search of a 300-row request: nothing failed, 301 was only its cap.
    const capped = {
      lines: 298,
      head: older.slice(1500 - 296, 1500 - 280).join("\n"),
      fails: 301,
      exact: false,
      cap: 300,
    };
    const h = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const got = await readRecentRows(h.request, { ...read, lines: 1000, hint: capped });
    expect(got!.rows).toHaveLength(1000);
  });

  it("reads the rows above a tall screen even when they are within the search's tolerance", async () => {
    // A 128-row screen with one row above it: the tolerance (2 rows at 128) must not end the
    // search before any text read.
    const screen = Array.from({ length: 128 }, (_, i) => `screen ${i + 1}`);
    const h = herdr(screen, transcript(["above"], screen));
    const got = await readRecentRows(h.request, {
      ...read,
      viewportRows: 128,
      lines: 129,
      anchorRows: 128,
    });
    expect(h.lines).toEqual([129]);
    expect(got!.rows.map(plainText)).toEqual(["above", ...screen]);
    // And a search near the request's cap reads the cap rather than stopping a few rows short.
    const older = Array.from({ length: 1500 }, (_, i) => `row ${i + 1}`);
    const near = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const hint = { lines: 990, head: "stale", fails: 1001, exact: false, cap: 1000 };
    const full = await readRecentRows(near.request, { ...read, lines: 1000, hint });
    expect(full!.rows).toHaveLength(1000);
  });

  it("trusts an exact size only up to the request it was found for, and pages ask for all rows", async () => {
    const older = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`);
    // Found with a 200-row request: exact for that request only.
    const capped = {
      lines: 200,
      head: older.slice(102, 118).join("\n"),
      fails: 201,
      exact: true,
      cap: 200,
    };
    const same = herdr(["one", "two"], transcript(older, ["one", "two"]));
    await readRecentRows(same.request, { ...read, lines: 200, hint: capped });
    expect(same.lines).toEqual([200]);
    const larger = herdr(["one", "two"], transcript(older, ["one", "two"]));
    const got = await readRecentRows(larger.request, { ...read, lines: 1000, hint: capped });
    expect(got!.textRows).toBeGreaterThan(200);
    // A history page knows how many rows exist and asks for all of them at once.
    const page = herdr(["one", "two"], transcript(older, ["one", "two"]));
    await readRecentRows(page.request, { ...read, lines: 150, expect: 302 });
    expect(page.lines).toEqual([150]);
  });
});

describe("keepShownRows", () => {
  const rows = (...text: string[]) => text.map((t) => ({ r: t ? [{ t }] : [] }));
  const numbered = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `row ${from + i}`);
  const shown = { above: rows(...numbered(1, 300)), visible: rows("done", "> ") };
  const text = (got: ReturnType<typeof keepShownRows>) => got?.map(plainText);

  it("puts the rows sent before back on top of a shorter read of the same rows", () => {
    const got = keepShownRows(
      shown,
      { above: rows(...numbered(61, 300)), visible: shown.visible },
      1000,
    );
    expect(text(got)).toEqual(numbered(1, 300));
  });

  it("keeps them above new rows that follow the old ones", () => {
    const next = { above: rows(...numbered(101, 300), "new 1", "new 2"), visible: rows("> ") };
    expect(text(keepShownRows(shown, next, 1000))).toEqual([...numbered(1, 300), "new 1", "new 2"]);
    // Never more than the seed asked for.
    expect(text(keepShownRows(shown, next, 250))).toEqual(
      [...numbered(1, 300), "new 1", "new 2"].slice(-250),
    );
  });

  it("keeps them when the read brought nothing above an unchanged screen of content", () => {
    const screen = rows(...Array.from({ length: 10 }, (_, i) => `screen ${i + 1}`));
    const full = { above: shown.above, visible: screen };
    expect(text(keepShownRows(full, { above: [], visible: screen }, 1000))).toEqual(
      numbered(1, 300),
    );
    expect(keepShownRows(full, { above: [], visible: rows("cleared", "> ") }, 1000)).toBeNull();
    // A screen of a few rows (an empty prompt box, say) can look the same in a new session.
    expect(keepShownRows(shown, { above: [], visible: shown.visible }, 1000)).toBeNull();
  });

  it("never re-attaches old rows on a short read that shares only a border row", () => {
    // Prompt borders and separators repeat across sessions: one row in common proves nothing.
    const old = { above: rows(...numbered(1, 300), "────"), visible: rows("done", "> ") };
    const cleared = { above: rows("────"), visible: rows("new session", "> ") };
    expect(keepShownRows(old, cleared, 1000)).toBeNull();
    const two = { above: rows("row 300", "────"), visible: rows("new session", "> ") };
    expect(keepShownRows(old, two, 1000)).toBeNull();
    // The same short rows over the same screen: nothing changed, so the old rows stand.
    const same = { above: rows("row 300", "────"), visible: old.visible };
    expect(text(keepShownRows(old, same, 1000))).toEqual([...numbered(1, 300), "────"]);
  });

  it("never keeps them after a /clear, a new session or rewritten rows", () => {
    // A new, short transcript.
    const cleared = { above: rows("Claude Code banner", "", "> /clear"), visible: rows("> ") };
    expect(keepShownRows(shown, cleared, 1000)).toBeNull();
    // A row in the middle changed: the old rows above it no longer line up.
    const rewritten = numbered(61, 300);
    rewritten[100] = "edited";
    expect(
      keepShownRows(shown, { above: rows(...rewritten), visible: shown.visible }, 1000),
    ).toBeNull();
    // Only blank rows in common.
    const blank = { above: rows("a", "", ""), visible: rows("> ") };
    const after = { above: rows("", ""), visible: rows("> ") };
    expect(keepShownRows(blank, after, 1000)).toBeNull();
    // Too few rows in common to be sure.
    const tail = {
      above: rows("row 299", "row 300", "x", "y", "z", "w", "v", "u", "t"),
      visible: rows("> "),
    };
    expect(keepShownRows(shown, tail, 1000)).toBeNull();
  });
});
