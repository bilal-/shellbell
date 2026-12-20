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
/** First step above a working size while growing; doubled on each success. */
const GROWTH_STEP = 64;
/**
 * The first text read of a transcript with no remembered size. Herdr 0.9.5 seems to give a
 * transcript read under a second to render: live, reads of up to ~340 rows of a Claude Code
 * transcript came back in 0.45-0.8 s, while any larger read (whether 400 rows of a 418-row
 * transcript or 1000) took ~0.9 s and usually came back as the screen alone. Asking for 1000
 * first nearly always wasted a read, so the search grows from here instead.
 */
export const FIRST_TEXT_LINES = 256;

/**
 * The largest text read Herdr last answered in full for one transcript, and its first rows. The
 * next read starts there: the same first rows mean the transcript has not grown, so one read
 * is enough; Herdr renders the whole transcript for every read, so each one costs.
 */
export interface TranscriptHint {
  readonly lines: number;
  readonly head: string;
  /** The smallest read known to come back as the screen alone, above `lines`. */
  readonly fails: number;
  /** The search reached its end: no larger read can bring more rows. */
  readonly exact: boolean;
  /** The most rows that search could ask for; a larger request makes `exact` moot. */
  readonly cap: number;
}

/** A time limit on the search; reads that would end past `deadline` are not started. */
export interface ReadBudget {
  readonly now: () => number;
  readonly deadline: number;
  /** The reader stopped caring (its stream closed); start no more reads. */
  readonly stopped?: () => boolean;
}

/** The rows a seed last sent the phone for one terminal, and the screen they were above. */
export interface ShownRows {
  readonly cols: number;
  readonly viewportRows: number;
  readonly agent: boolean;
  readonly above: readonly Line[];
  readonly visible: readonly Line[];
}

function remember<T>(map: Map<string, T>, key: string, value: T, limit: number): void {
  map.delete(key);
  map.set(key, value);
  for (const old of map.keys()) {
    if (map.size <= limit) break;
    map.delete(old);
  }
}

/**
 * Bounded per-terminal transcript hints and last-sent rows, and one transcript read at a time
 * per terminal.
 */
export class TranscriptReads {
  private readonly hints = new Map<string, TranscriptHint>();
  private readonly shownRows = new Map<string, ShownRows>();
  private readonly queues = new Map<string, Promise<unknown>>();
  constructor(private readonly limit = 64) {}

  get(key: string): TranscriptHint | undefined {
    return this.hints.get(key);
  }
  set(key: string, hint: TranscriptHint): void {
    remember(this.hints, key, hint, this.limit);
  }
  /** A terminal's pane closed or a new agent started in it: nothing it read still applies. */
  forget(key: string): void {
    this.hints.delete(key);
    this.shownRows.delete(key);
  }
  forgetShown(key: string): void {
    this.shownRows.delete(key);
  }
  shown(key: string): ShownRows | undefined {
    return this.shownRows.get(key);
  }
  setShown(key: string, rows: ShownRows): void {
    remember(this.shownRows, key, rows, this.limit);
  }
  delete(key: string): void {
    this.hints.delete(key);
  }
  /**
   * Herdr 0.9.5 renders a transcript for one text read at a time: a second read of the same
   * pane while one is running comes back at once as the screen alone, which the size search
   * would take for "past the top". Live, three concurrent 300-line reads gave 300, 48 and 48
   * rows. So reads of one terminal's transcript queue behind each other.
   */
  exclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return next;
  }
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
 * A text read that asks for more rows than the transcript holds, or more than Herdr renders in
 * time (see `FIRST_TEXT_LINES`), usually gets only the screen back (`truncated: false`). A text
 * read that brings nothing above the ANSI rows therefore does not end the search: it grows from
 * `FIRST_TEXT_LINES` by doubling steps until a read fails, then halves the range between the
 * largest size known to work and the smallest known to fail, at most `TEXT_READ_RETRIES` more
 * reads; the largest read that brings rows above the screen wins. Text rows are still used only
 * when their last rows match the ANSI rows.
 *
 * With a `hint` from an earlier read of the same transcript the first text read asks for the
 * remembered size. Unchanged first rows end the search there when the hint was exact, and
 * resume it between the remembered bounds when it was not; a transcript that grew is searched
 * upward from it, one that shrank downward. The result carries the hint for the next read.
 *
 * A `budget` bounds the search in time: the phone gives up on a stream whose first screen takes
 * more than 5 s, so a seed keeps the best rows found in time and leaves the hint inexact for
 * the next read to finish.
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
    /** Treat an exact hint as inexact: check its size again (an explicit refresh). */
    recheck?: boolean;
    budget?: ReadBudget;
    /** Most text reads to make; defaults to one plus `TEXT_READ_RETRIES`. */
    maxReads?: number;
  },
): Promise<{
  rows: Line[];
  textRows: number;
  hint?: TranscriptHint;
  /**
   * The rows reach the transcript's top or fill the request. When false, Herdr holds more rows
   * above them that this read did not get (its render limit, a cut-short search).
   */
  complete: boolean;
} | null> {
  const params = { pane_id: read.paneId, source: "recent" };
  // Checked first, so a read queued behind others (see `TranscriptReads.exclusive`) for a
  // stream that has since closed makes no native read at all.
  if (read.budget?.stopped?.()) return null;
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
  const alone = { rows: ansi, textRows: 0, complete: false };
  if (ansi.length >= Math.min(read.lines, read.expect ?? read.lines))
    return { ...alone, complete: true };
  if (ansi.length === 0) return alone;

  /**
   * Rows above the ANSI ones from a text read of `lines` rows. `"none"`: Herdr gave no rows above
   * them; `"short"`: none either, but only because all `lines` rows fell in the screen's blank
   * tail, so a larger read may bring some; `"unusable"`: not a plain text read of this range (a row with a control character,
   * say), so no read this large is usable; `"alone"`: this Herdr has no text reads at all, so
   * the ANSI rows stand alone.
   */
  const textRead = async (
    lines: number,
  ): Promise<
    | { rows: Line[]; truncated: boolean; read: number }
    | "none"
    | "short"
    | "unusable"
    | "alone"
    | null
  > => {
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
    // A smaller read may still stop below the row that made it unusable.
    if (!text) return "unusable";
    const count = text.rows.length;
    // Ghostty leaves trailing blank rows off; a text read may keep the screen's blank tail. Blank
    // rows are alike, so dropping the extra ones (no more than the screen could have trimmed)
    // cannot shift a row with content.
    const extra = trailingBlank(text.rows) - trailingBlank(ansi);
    const drop = Math.max(0, Math.min(extra, read.viewportRows - read.anchorRows));
    if (drop > 0) text.rows.splice(text.rows.length - drop);
    if (text.rows.length <= ansi.length)
      // Every row asked for, and more above them: this read was too small, not past the top.
      return text.truncated && count >= lines ? "short" : "none";
    const older = text.rows.length - ansi.length;
    if (ansi.some((row, i) => plainText(row) !== plainText(text.rows[older + i]!))) return null;
    return {
      rows: [...text.rows.slice(0, older), ...ansi],
      truncated: text.truncated,
      // Rows Herdr returned: a later read of this size reaches the same top row.
      read: count,
    };
  };

  type Found = Exclude<
    Awaited<ReturnType<typeof textRead>>,
    "none" | "short" | "unusable" | "alone" | null
  >;
  const head = (rows: readonly Line[]) => rows.slice(0, HEAD_ROWS).map(plainText).join("\n");
  let best: Found | null = null;
  let works = ansi.length;
  let fails = read.lines + 1;
  let reads = 0;
  let exact = false;
  const budget = read.budget;
  // The longest read so far: a read expected to end past the deadline is not started.
  let cost = 0;
  const timedRead = async (lines: number) => {
    const started = budget?.now() ?? 0;
    const got = await textRead(lines);
    reads++;
    if (budget) cost = Math.max(cost, budget.now() - started);
    return got;
  };
  /**
   * The search is over: every requested row was read, or a size known to fail is close to one
   * known to work. The request's size is a cap, not a failure, so the tolerance never applies
   * against it: a 128-row screen with one row above it still reads that row. Nor before any
   * read brought a row: then only adjacent bounds end it.
   */
  const settled = () =>
    works >= read.lines ||
    (fails <= read.lines && (best ? closeEnough(works, fails) : fails - works <= 1));
  const canRead = () =>
    reads < (read.maxReads ?? 1 + TEXT_READ_RETRIES) &&
    !budget?.stopped?.() &&
    (!budget || reads === 0 || budget.now() + cost <= budget.deadline);
  const done = (found: Found) => ({
    rows: found.rows,
    textRows: found.rows.length - ansi.length,
    // Herdr's own end of the transcript, or every row asked for. (A read past Herdr's render
    // limit also says `truncated: false`, but it brings no rows above the screen: never found.)
    complete: !found.truncated || found.read >= read.lines,
    hint: {
      lines: found.read,
      head: head(found.rows),
      fails: Math.min(fails, read.lines + 1),
      exact: exact || !found.truncated || settled(),
      cap: read.lines,
    },
  });
  // From a working size, grow by doubling steps until a read fails; then halve the gap.
  let step = GROWTH_STEP;
  // A remembered size: one read when the transcript is unchanged.
  const hint = read.hint;
  // A size equal to the request counts: a read of every requested row is the best one there is.
  // One larger than the request (found for a taller one) means the whole request should work.
  const size = hint ? Math.min(hint.lines, read.lines) : 0;
  if (hint && size > ansi.length && canRead()) {
    const got = await timedRead(size);
    if (got === null) return null;
    if (got === "alone") return alone;
    if (got === "none" || got === "unusable") fails = size;
    else if (got === "short") works = size;
    else {
      best = got;
      works = size;
      if (!got.truncated) return done(got);
      if (head(got.rows) === hint.head) {
        if (hint.exact && !read.recheck && read.lines <= hint.cap) {
          exact = true;
          return done(got);
        }
        // Unchanged since an unfinished search: carry on between its bounds.
        // Its upper bound counts only if a read failed there, not if it was an earlier cap.
        if (!read.recheck && !hint.exact) {
          if (hint.fails <= hint.cap) fails = Math.min(fails, Math.max(hint.fails, works + 1));
        }
        // Checking a size again: a small step first, since it was close to the limit.
        else step = 2 * Math.max(1, Math.floor(works / 64));
      }
    }
  }
  while (!settled() && canRead()) {
    const lines =
      fails > read.lines
        ? best
          ? Math.min(read.lines, works + step)
          : // A page read (rows known to exist) asks for them all first, as it always has.
            read.expect !== undefined
            ? read.lines
            : Math.min(read.lines, Math.max(FIRST_TEXT_LINES, works + 1))
        : Math.floor((works + fails) / 2);
    if (fails > read.lines && best) step *= 2;
    const got = await timedRead(lines);
    if (got === null) return null;
    if (got === "alone") return best ? done(best) : alone;
    // Rows already validated stand; the search carries on below this size.
    if (got === "none" || got === "unusable") fails = lines;
    else if (got === "short") works = lines;
    else {
      best = got;
      works = lines;
      // Herdr returned everything it has, or all that was asked: no larger read adds a row.
      if (!got.truncated || lines >= read.lines) {
        exact = true;
        break;
      }
    }
  }
  return best ? done(best) : alone;
}

/** Rows the old and new reads must share before the old ones above them are kept. */
const KEEP_OVERLAP = 8;

/**
 * The rows above the screen a seed should send when its read stopped short of rows it sent
 * before (see `readRecentRows`'s `complete`): Herdr 0.9.5's render limit moves between reads
 * (live, from 318 to 345 rows of one transcript), so an unchanged transcript can read shorter
 * than last time. When the new rows begin with the bottom of the rows shown before (at least
 * `KEEP_OVERLAP` of them, not all blank) the transcript only kept them or added rows below
 * them, so the older shown rows go back on top. A read of fewer rows needs the same screen
 * as before too, and with no rows at all a screen of at least `KEEP_OVERLAP` content rows.
 * Anything else (a `/clear`, a new session, rewritten rows) is `null`: the new read stands.
 * At most `max` rows come back.
 */
export function keepShownRows(
  previous: { above: readonly Line[]; visible: readonly Line[] },
  next: { above: readonly Line[]; visible: readonly Line[] },
  max: number,
): Line[] | null {
  const old = previous.above.map(plainText);
  const now = next.above.map(plainText);
  if (now.length < KEEP_OVERLAP) {
    // Too few rows to line up on their own (a border or a prompt row repeats across sessions):
    // only an unchanged screen with the same rows over it, or with no rows read over it and
    // enough content of its own, says nothing changed.
    const screen = next.visible.map(plainText);
    const content = screen.filter((row) => row !== "").length;
    const same =
      screen.length === previous.visible.length &&
      content > 0 &&
      screen.every((row, i) => row === plainText(previous.visible[i]!)) &&
      now.length < old.length &&
      now.every((row, i) => row === old[old.length - now.length + i]) &&
      (now.some((row) => row !== "") || content >= KEEP_OVERLAP);
    return same
      ? [...previous.above.slice(0, old.length - now.length), ...next.above].slice(-max)
      : null;
  }
  // The largest overlap first: the fewest rows taken for new.
  for (let from = 1; from < old.length; from++) {
    const overlap = old.length - from;
    if (overlap < KEEP_OVERLAP) break;
    if (overlap > now.length) continue;
    let same = true;
    let content = false;
    for (let i = 0; i < overlap && same; i++) {
      same = old[from + i] === now[i];
      content ||= now[i] !== "";
    }
    if (same && content) return [...previous.above.slice(0, from), ...next.above].slice(-max);
  }
  return null;
}

/**
 * Where the search stops. Herdr's limit is a render time, not a row count, so the boundary moves
 * from read to read (live, the largest full read of one transcript ranged from 318 to 345 rows);
 * halving it down to one row only spends reads on noise.
 */
function closeEnough(works: number, fails: number): boolean {
  return fails - works <= Math.max(1, Math.floor(works / 64));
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
