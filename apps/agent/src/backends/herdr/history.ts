import { isDeepStrictEqual } from "node:util";
import { type Line, parseSgrLine } from "@shellbell/protocol";
import { HerdrError, UNSUPPORTED_CODES } from "./client.js";
import { lineCells, parseAnsiLines } from "./convert.js";

export interface HerdrHistoryFacts {
  readonly paneId: string;
  readonly terminalId: string;
  readonly revision: number;
  readonly history: number;
  readonly viewportRows: number;
  readonly offset: number;
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSafePositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function parseHistoryFacts(
  value: unknown,
  paneId: string,
  terminalId: string,
): HerdrHistoryFacts | null {
  if (!isRecord(value) || value.type !== "pane_info" || !isRecord(value.pane)) return null;

  const pane = value.pane;
  if (
    typeof pane.pane_id !== "string" ||
    pane.pane_id.length === 0 ||
    pane.pane_id !== paneId ||
    typeof pane.terminal_id !== "string" ||
    pane.terminal_id.length === 0 ||
    pane.terminal_id !== terminalId ||
    !isSafeNonnegativeInteger(pane.revision) ||
    !isRecord(pane.scroll)
  ) {
    return null;
  }

  const scroll = pane.scroll;
  if (
    !isSafeNonnegativeInteger(scroll.offset_from_bottom) ||
    !isSafeNonnegativeInteger(scroll.max_offset_from_bottom) ||
    !isSafePositiveInteger(scroll.viewport_rows) ||
    scroll.offset_from_bottom > scroll.max_offset_from_bottom ||
    scroll.max_offset_from_bottom > Number.MAX_SAFE_INTEGER - scroll.viewport_rows
  ) {
    return null;
  }

  return {
    paneId: pane.pane_id,
    terminalId: pane.terminal_id,
    revision: pane.revision,
    history: scroll.max_offset_from_bottom,
    viewportRows: scroll.viewport_rows,
    offset: scroll.offset_from_bottom,
  };
}

export function exactPhysicalRows(
  value: unknown,
  expected: {
    paneId: string;
    source: "visible" | "recent";
    rows: number;
    cols: number;
    /** ANSI reads may omit trailing blank rows; callers validate their physical alignment. */
    minRows?: number;
  },
): Line[] | null {
  if (
    !isSafePositiveInteger(expected.rows) ||
    !isSafePositiveInteger(expected.cols) ||
    (expected.minRows !== undefined &&
      (!isSafeNonnegativeInteger(expected.minRows) || expected.minRows > expected.rows)) ||
    typeof expected.paneId !== "string" ||
    expected.paneId.length === 0 ||
    (expected.source !== "visible" && expected.source !== "recent") ||
    !isRecord(value) ||
    value.type !== "pane_read" ||
    !isRecord(value.read)
  ) {
    return null;
  }

  const read = value.read;
  if (
    typeof read.pane_id !== "string" ||
    read.pane_id.length === 0 ||
    read.pane_id !== expected.paneId ||
    read.source !== expected.source ||
    read.format !== "ansi" ||
    typeof read.text !== "string" ||
    typeof read.truncated !== "boolean"
  ) {
    return null;
  }

  const rows = parseAnsiLines(read.text);
  if (
    rows.length < (expected.minRows ?? expected.rows) ||
    rows.length > expected.rows ||
    rows.some((row) => lineCells(row) > expected.cols)
  ) {
    return null;
  }
  return rows;
}

/** Herdr can end a recent range at the cursor/last content instead of the viewport bottom.
 * Anchor to the captured visible suffix. An empty viewport has no known physical end row.
 */
export function alignRecentRows(
  lines: readonly Line[],
  expected: {
    viewportRows: number;
    historyRows: number;
    requestedRows: number;
    visible: readonly Line[];
  },
): { from: number; lines: Line[] } | null {
  const { visible, historyRows, viewportRows, requestedRows } = expected;
  if (visible.length === 0 || visible.length > viewportRows) return null;
  const trimmed = viewportRows - visible.length;
  const minRows = Math.max(
    visible.length,
    Math.min(requestedRows, historyRows + viewportRows) - trimmed,
  );
  if (lines.length < minRows || lines.length > requestedRows) return null;
  if (!isDeepStrictEqual(lines.slice(-visible.length), visible)) return null;
  const from = historyRows + visible.length - lines.length;
  return from >= 0 ? { from, lines: [...lines] } : null;
}

/** Extra text reads `readRecentRows` may make to find how many transcript rows Herdr will give. */
export const TEXT_READ_RETRIES = 8;
/** Rows compared to tell whether a transcript gained rows since its size was remembered. */
const HEAD_ROWS = 16;
/** First step above a remembered size once the transcript has grown; doubled on each success. */
const GROWTH_STEP = 64;

/**
 * The largest text read Herdr last answered in full for one transcript, and its first rows. The
 * next read starts there: the same first rows mean the transcript has not grown, so one read
 * is enough; Herdr renders the whole transcript for every read, so each one costs.
 */
export interface TranscriptHint {
  readonly lines: number;
  readonly head: string;
}

/**
 * Herdr 0.9.5 can stop an ANSI `recent` read at the screen while a `text` read of the same
 * range returns the rows above it. Probed on an idle Claude Code pane (alternate screen,
 * `max_offset_from_bottom` 0, 48 rows): `--format ansi --lines 300` gave the 48 screen rows
 * whatever `--lines` was, `--format text` gave 300 rows ending in the same 48;
 * `recent_unwrapped` behaved the same. So whether the ANSI read is complete is decided per read:
 * when it returns fewer rows than asked (and than `expect` rows known to exist), the rows above
 * the ANSI ones come from a text read, without colour. The text read is used only when its last
 * rows match every ANSI row's text exactly, so a text row can never land on the wrong line; a
 * mismatch is `null` (the caller retries later), never a guess. A refused or malformed text
 * read leaves the ANSI rows standing alone, as before.
 *
 * A text read that asks for more rows than the transcript holds usually gets only the screen
 * back (`truncated: false`): on that pane, with about 350 transcript rows, `--lines 345` gave
 * 345 rows (`truncated: true`) and `--lines 350` or `1000` gave the 48 screen rows. Seeds ask
 * for 1000, so they lost the whole transcript. A text read that brings nothing above the ANSI
 * rows is therefore retried with fewer lines, halving the range between the largest size known
 * to work and the smallest known to fail, at most `TEXT_READ_RETRIES` times; the largest read
 * that brings rows above the screen wins. From 1000 lines that ends within about 4 rows of the
 * transcript's top, so only its oldest few rows (the agent's banner) can be missed. Each read
 * costs Herdr a transcript render (about 0.5-0.9 s there), hence the bound.
 *
 * With a `hint` from an earlier read of the same transcript the first text read asks for the
 * remembered size. Unchanged first rows (or a complete read) end the search there; a transcript
 * that grew is searched upward from it, one that shrank downward. The result carries the hint
 * for the next read.
 */
export async function readRecentRows(
  request: <T>(method: string, params: Record<string, unknown>) => Promise<T>,
  read: {
    paneId: string;
    cols: number;
    viewportRows: number;
    lines: number;
    /** The ANSI read must hold at least these rows, its visible suffix. */
    anchorRows: number;
    /** Rows Herdr's facts say the range holds; omitted when they cannot say (an agent transcript). */
    expect?: number;
    /** The ANSI read's result when the caller already made it. */
    ansi?: unknown;
    /** What an earlier read of this transcript found; see `TranscriptHint`. */
    hint?: TranscriptHint;
  },
): Promise<{ rows: Line[]; textRows: number; hint?: TranscriptHint } | null> {
  const params = { pane_id: read.paneId, source: "recent" };
  const value =
    "ansi" in read
      ? read.ansi
      : await request("pane.read", { ...params, lines: read.lines, format: "ansi" });
  const ansi = exactPhysicalRows(value, {
    paneId: read.paneId,
    source: "recent",
    rows: read.lines,
    cols: read.cols,
    minRows: Math.min(read.anchorRows, read.lines),
  });
  if (!ansi) return null;
  const alone = { rows: ansi, textRows: 0 };
  if (ansi.length >= Math.min(read.lines, read.expect ?? read.lines) || ansi.length === 0)
    return alone;

  /**
   * Rows above the ANSI ones from a text read of `lines` rows. `"none"`: Herdr gave no rows above
   * them; `"alone"`: no usable text read at all, so the ANSI rows stand alone.
   */
  const textRead = async (
    lines: number,
  ): Promise<{ rows: Line[]; truncated: boolean; read: number } | "none" | "alone" | null> => {
    let textValue: unknown;
    try {
      textValue = await request("pane.read", { ...params, lines, format: "text" });
    } catch (err) {
      // A Herdr without text reads: the ANSI rows alone are still sound. Any other failure
      // (a busy agent, a gone pane) reaches the caller as the ANSI read's would.
      if (!(err instanceof HerdrError) || !UNSUPPORTED_CODES.has(err.code)) throw err;
      return "alone";
    }
    const text = plainRows(textValue, { paneId: read.paneId, rows: lines, cols: read.cols });
    // Not a plain text read of this range: nothing to add, and nothing wrong with the ANSI rows.
    if (!text) return "alone";
    const count = text.rows.length;
    // Ghostty leaves trailing blank rows off; a text read may keep the screen's blank tail. Blank
    // rows are alike, so dropping the extra ones (no more than the screen could have trimmed)
    // cannot shift a row with content.
    const extra = trailingBlank(text.rows) - trailingBlank(ansi);
    const drop = Math.max(0, Math.min(extra, read.viewportRows - read.anchorRows));
    if (drop > 0) text.rows.splice(text.rows.length - drop);
    if (text.rows.length <= ansi.length) return "none";
    const older = text.rows.length - ansi.length;
    if (ansi.some((row, i) => plainText(row) !== plainText(text.rows[older + i]!))) return null;
    return {
      rows: [...text.rows.slice(0, older), ...ansi],
      truncated: text.truncated,
      // Rows Herdr returned: a later read of this size reaches the same top row.
      read: count,
    };
  };

  type Found = Exclude<Awaited<ReturnType<typeof textRead>>, "none" | "alone" | null>;
  const head = (rows: readonly Line[]) => rows.slice(0, HEAD_ROWS).map(plainText).join("\n");
  const done = (found: Found) => ({
    rows: found.rows,
    textRows: found.rows.length - ansi.length,
    hint: { lines: found.read, head: head(found.rows) },
  });
  let best: Found | null = null;
  let works = ansi.length;
  let fails = read.lines + 1;
  let reads = 0;
  // A remembered size: one read when the transcript is unchanged.
  const hint = read.hint;
  if (hint && hint.lines > ansi.length && hint.lines < read.lines) {
    const got = await textRead(hint.lines);
    reads++;
    if (got === null) return null;
    if (got === "alone") return alone;
    if (got === "none") fails = hint.lines;
    else {
      if (!got.truncated || head(got.rows) === hint.head) return done(got);
      best = got;
      works = hint.lines;
    }
  }
  // Grow by doubling steps above a known working size, then halve the gap to the first failure.
  let step = GROWTH_STEP;
  while (fails - works > 1 && reads < 1 + TEXT_READ_RETRIES) {
    const lines =
      fails > read.lines
        ? best
          ? Math.min(read.lines, works + step)
          : read.lines
        : Math.floor((works + fails) / 2);
    if (fails > read.lines && best) step *= 2;
    const got = await textRead(lines);
    reads++;
    if (got === null) return null;
    if (got === "alone") return alone;
    if (got === "none") fails = lines;
    else {
      best = got;
      // Herdr returned everything it has; no larger read can add a row.
      if (!got.truncated || lines >= read.lines) break;
      works = lines;
    }
  }
  return best ? done(best) : alone;
}

function trailingBlank(rows: readonly Line[]): number {
  let n = 0;
  while (n < rows.length && plainText(rows[rows.length - 1 - n]!) === "") n++;
  return n;
}

/** A row's characters without style or trailing blanks: what a text read reports for it. */
export function plainText(line: Line): string {
  return line.r
    .map((run) => run.t)
    .join("")
    .trimEnd();
}

/** A `format: "text"` recent read as unstyled rows; `null` if any row is not plain text. */
function plainRows(
  value: unknown,
  expected: { paneId: string; rows: number; cols: number },
): { rows: Line[]; truncated: boolean } | null {
  if (!isRecord(value) || value.type !== "pane_read" || !isRecord(value.read)) return null;
  const read = value.read;
  if (
    read.pane_id !== expected.paneId ||
    read.source !== "recent" ||
    read.format !== "text" ||
    typeof read.text !== "string"
  )
    return null;
  const truncated = read.truncated === true;
  if (read.text === "") return { rows: [], truncated };
  const rows = read.text.split("\n").map((row) => (row.endsWith("\r") ? row.slice(0, -1) : row));
  if (rows.length > 1 && rows.at(-1) === "") rows.pop();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a text row must hold none.
  if (rows.length > expected.rows || rows.some((row) => /[\x00-\x1f\x7f]/.test(row))) return null;
  // With no ESC in a row, parsing yields its characters unstyled (wide ones measured).
  const lines = rows.map(parseSgrLine);
  return lines.some((line) => lineCells(line) > expected.cols) ? null : { rows: lines, truncated };
}
