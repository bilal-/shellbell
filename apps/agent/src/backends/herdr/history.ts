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
  },
): Promise<{ rows: Line[]; textRows: number } | null> {
  const params = { pane_id: read.paneId, source: "recent", lines: read.lines };
  const value =
    "ansi" in read ? read.ansi : await request("pane.read", { ...params, format: "ansi" });
  const ansi = exactPhysicalRows(value, {
    paneId: read.paneId,
    source: "recent",
    rows: read.lines,
    cols: read.cols,
    minRows: Math.min(read.anchorRows, read.lines),
  });
  if (!ansi) return null;
  if (ansi.length >= Math.min(read.lines, read.expect ?? read.lines) || ansi.length === 0)
    return { rows: ansi, textRows: 0 };
  let textValue: unknown;
  try {
    textValue = await request("pane.read", { ...params, format: "text" });
  } catch (err) {
    // A Herdr without text reads: the ANSI rows alone are still sound. Any other failure
    // (a busy agent, a gone pane) reaches the caller as the ANSI read's would.
    if (!(err instanceof HerdrError) || !UNSUPPORTED_CODES.has(err.code)) throw err;
    return { rows: ansi, textRows: 0 };
  }
  const text = plainRows(textValue, { paneId: read.paneId, rows: read.lines, cols: read.cols });
  // Not a plain text read of this range: nothing to add, and nothing wrong with the ANSI rows.
  if (!text) return { rows: ansi, textRows: 0 };
  // Ghostty leaves trailing blank rows off; a text read may keep the screen's blank tail. Blank
  // rows are alike, so dropping the extra ones (no more than the screen could have trimmed)
  // cannot shift a row with content.
  const extra = trailingBlank(text) - trailingBlank(ansi);
  const drop = Math.max(0, Math.min(extra, read.viewportRows - read.anchorRows));
  if (drop > 0) text.splice(text.length - drop);
  if (text.length <= ansi.length) return { rows: ansi, textRows: 0 };
  const older = text.length - ansi.length;
  if (ansi.some((row, i) => plainText(row) !== plainText(text[older + i]!))) return null;
  return { rows: [...text.slice(0, older), ...ansi], textRows: older };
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
): Line[] | null {
  if (!isRecord(value) || value.type !== "pane_read" || !isRecord(value.read)) return null;
  const read = value.read;
  if (
    read.pane_id !== expected.paneId ||
    read.source !== "recent" ||
    read.format !== "text" ||
    typeof read.text !== "string"
  )
    return null;
  if (read.text === "") return [];
  const rows = read.text.split("\n").map((row) => (row.endsWith("\r") ? row.slice(0, -1) : row));
  if (rows.length > 1 && rows.at(-1) === "") rows.pop();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a text row must hold none.
  if (rows.length > expected.rows || rows.some((row) => /[\x00-\x1f\x7f]/.test(row))) return null;
  // With no ESC in a row, parsing yields its characters unstyled (wide ones measured).
  const lines = rows.map(parseSgrLine);
  return lines.some((line) => lineCells(line) > expected.cols) ? null : lines;
}
