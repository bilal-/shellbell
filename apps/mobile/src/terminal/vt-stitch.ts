import { STREAM_LIMITS, VT_CONTINUATION_PREAMBLE } from "@shellbell/protocol";
import {
  type CheckpointTerminal,
  type HistorySerializer,
  restoreVtHistory,
  type VtHistoryCheckpoint,
} from "./vt-checkpoint";

/**
 * A Herdr idle replacement carries only the transcript Herdr could read (about 1,000-2,000
 * rows), and a reconnect seed only the current screen. The phone keeps its own older rows
 * above either: it finds where the new seed begins inside its old rows (history plus the old
 * screen) and drops only the overlapping rows, so nothing is shown twice. Without a
 * confident match the old screen is dropped and a divider marks the unverified join.
 */
export const STITCH_MIN_ROWS = 8;
export const STITCH_MIN_CHARS = 16;
/** Mostly blank leading rows may extend the probe; this bounds the comparison work. */
const STITCH_MAX_ROWS = 256;
export const STITCH_GAP_LABEL = "[Earlier rows from this phone · some rows may be missing]";
export const RECONNECT_GAP_LABEL = "[History may have a gap or overlap]";

const PREAMBLE = new TextEncoder().encode(VT_CONTINUATION_PREAMBLE);
/** A stitched seed may grow by the preamble that replaces its leading full reset. */
export const VT_STITCH_SEED_BYTES = STREAM_LIMITS.screenBytes + PREAMBLE.byteLength;

/**
 * A Herdr seed without native proof starts with RIS, which also erases xterm's scrollback:
 * the kept phone rows restored before it. The continuation preamble resets the same parser
 * and screen state but keeps scrollback. The log stores the result, so replay matches.
 */
export function keepScrollback(seed: Uint8Array): Uint8Array {
  if (seed[0] !== 0x1b || seed[1] !== 0x63) return new Uint8Array(seed);
  const out = new Uint8Array(PREAMBLE.byteLength + seed.byteLength - 2);
  out.set(PREAMBLE);
  out.set(seed.subarray(2), PREAMBLE.byteLength);
  return out;
}

export interface StitchMatch {
  /** Old history row where the replacement's first nonblank row begins. */
  readonly at: number;
  /** Leading blank replacement rows before that first nonblank row. */
  readonly offset: number;
}
export interface StitchPlan {
  /** Old rows [0, to) stay above the replacement. */
  readonly to: number;
  /** No confident overlap: a divider separates the kept old rows from the replacement. */
  readonly gap: boolean;
  readonly match: StitchMatch | null;
}

const blank = (row: string) => row.trim() === "";
const weight = (row: string) => row.replace(/\s/g, "").length;

/**
 * Compare plain row text (trimmed right). Require at least 8 consecutive equal rows carrying
 * at least 16 non-space characters, and take the newest (last) position in the old history:
 * an agent transcript often repeats identical blocks, and the replacement continues the latest.
 */
export function findStitch(
  old: readonly string[],
  replacement: readonly string[],
): StitchMatch | null {
  const want = replacement.map((row) => row.trimEnd());
  let offset = 0;
  while (offset < want.length && blank(want[offset]!)) offset++;
  let size = 0;
  let chars = 0;
  while (
    offset + size < want.length &&
    size < STITCH_MAX_ROWS &&
    (size < STITCH_MIN_ROWS || chars < STITCH_MIN_CHARS)
  ) {
    chars += weight(want[offset + size]!);
    size++;
  }
  if (size < STITCH_MIN_ROWS || chars < STITCH_MIN_CHARS) return null;
  const first = want[offset]!;
  for (let at = old.length - size; at >= 0; at--) {
    if (old[at]!.trimEnd() !== first) continue;
    let same = 1;
    while (same < size && old[at + same]!.trimEnd() === want[offset + same]) same++;
    if (same === size) return { at, offset };
  }
  return null;
}

/** `screen`: first old row that was on the old screen rather than in its history. */
export function planStitch(
  old: readonly string[],
  replacement: readonly string[],
  screen = old.length,
): StitchPlan {
  const match = findStitch(old, replacement);
  if (!match) {
    const to = Math.min(screen, old.length);
    return { to, gap: to > 0, match: null };
  }
  // The replacement's own leading blank rows stand in for the old blank rows right above it.
  let to = match.at;
  for (let skipped = 0; skipped < match.offset && to > 0 && blank(old[to - 1]!); skipped++) to--;
  return { to, gap: false, match };
}

/** Where an old history row is after the stitch, given the first kept row and kept row count. */
export function stitchedRow(row: number, plan: StitchPlan, start: number, kept: number): number {
  if (row < start) return 0;
  if (row < plan.to || !plan.match) return Math.min(row - start, kept);
  return kept + plan.match.offset + (row - plan.match.at);
}

const encoder = new TextEncoder();

/**
 * Rebuild the kept old rows (plus the gap divider) as one canonical history checkpoint. The
 * newest kept rows win: the oldest are dropped first until the bytes and rows fit the budgets
 * left over by the replacement. Leaves `term` holding the old rows; the caller restores the
 * returned checkpoint and replays the replacement seed after it.
 */
export async function stitchVtHistory(
  term: CheckpointTerminal,
  serializer: HistorySerializer,
  old: VtHistoryCheckpoint,
  plan: StitchPlan,
  cols: number,
  rows: number,
  budget: number,
  rowBudget: number,
  label = STITCH_GAP_LABEL,
): Promise<{ history: VtHistoryCheckpoint; start: number }> {
  const extra = plan.gap ? 1 : 0;
  const to = plan.to;
  const nothing = (start: number) => ({
    history: { data: new Uint8Array(), rows: 0, dropped: old.dropped || to > 0 },
    start,
  });
  if (to === 0 || to > old.rows || rowBudget <= extra || budget <= 0) return nothing(to);
  await restoreVtHistory(term, old, cols, rows);
  // Serialized rows end on their last row; the divider is one more dim row after them.
  const divider = plan.gap
    ? encoder.encode(`\x1b[0m\r\n\x1b[2m${label.slice(0, cols)}\x1b[0m`)
    : null;
  const serialize = (start: number) => {
    const rows = encoder.encode(
      serializer.serialize({
        range: { start, end: to - 1 },
        excludeModes: true,
        excludeAltBuffer: true,
      }),
    );
    if (!divider) return rows;
    const joined = new Uint8Array(rows.byteLength + divider.byteLength);
    joined.set(rows);
    joined.set(divider, rows.byteLength);
    return joined;
  };
  let start = Math.max(0, to - (rowBudget - extra));
  let data: Uint8Array = serialize(start);
  if (data.byteLength > budget) {
    // Serialized size is not strictly additive; the final range is authoritative.
    let low = start + 1;
    let high = to;
    let found: Uint8Array | null = null;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const encoded = serialize(middle);
      if (encoded.byteLength <= budget) {
        high = middle;
        found = encoded;
      } else low = middle + 1;
    }
    start = low;
    if (start >= to) return nothing(to);
    data = found && high === start ? found : serialize(start);
    if (data.byteLength > budget) return nothing(to);
  }
  return {
    history: {
      data,
      rows: to - start + extra,
      dropped: old.dropped || start > 0,
      ...(plan.gap ? { gap: true } : {}),
    },
    start,
  };
}
