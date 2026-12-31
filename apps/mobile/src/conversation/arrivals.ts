import { GAP_ID } from "../net/mobile-conversation";
import type { ConversationRow } from "./conversation-rows";

/** Which of a chat's rows arrived live while it was open, and how many the owner hasn't seen. */
export interface Arrivals {
  /** The rows last noted, newest first; null before the first page. */
  rows: readonly ConversationRow[] | null;
  /** Every row seen so far, by key. */
  seen: Set<string>;
  /** The entries the chat held when last noted, by id; null before the first page. */
  known: ReadonlySet<string> | null;
  /** When each row that arrived live did, so it rises in for a moment. */
  readonly at: Map<string, number>;
  /** Rows that arrived while the owner was scrolled away from the newest. */
  unseen: number;
}

export const newArrivals = (): Arrivals => ({
  rows: null,
  seen: new Set(),
  known: null,
  at: new Map(),
  unseen: 0,
});

/** Whether a row shows one of the entries in `among`. */
function showsOneOf(row: ConversationRow, among: ReadonlySet<string>): boolean {
  if (row.kind !== "work") return among.has(row.entry.id);
  return row.steps.some(
    (step) => (step.call && among.has(step.call.id)) || (step.result && among.has(step.result.id)),
  );
}

/**
 * Notes the rows a chat now has, newest first, built from `entries`, oldest first. A row is an
 * arrival when it is new and shows something said after everything the chat held before; the
 * first page, and older pages loaded above or into a gap, are not. Told by the entries'
 * order, not the rows': a row can sit below words older than it, as a result does once an older
 * page brings the call it answers, and the checklist moves to the newest end with each update.
 */
export function noteArrivals(
  track: Arrivals,
  rows: readonly ConversationRow[],
  entries: readonly { readonly id: string }[],
  { now, away, risesFor }: { now: number; away: boolean; risesFor: number },
): void {
  if (track.rows === rows) return;
  for (const [key, at] of track.at) if (now - at > risesFor) track.at.delete(key);
  // What came after the newest entry still here from before. An entry can go and come back
  // under another id, as the agent's last words do when a reconnect reads them again. With
  // none left, such as when the chat starts over, nothing can be told from an older page.
  const after = new Set<string>();
  let found = false;
  if (track.known)
    for (let i = entries.length - 1; i >= 0 && !found; i--) {
      const { id } = entries[i]!;
      if (track.known.has(id)) found = true;
      // The row standing for messages not loaded yet isn't one of them.
      else if (id !== GAP_ID) after.add(id);
    }
  for (const row of rows) {
    if (track.seen.has(row.key)) continue;
    track.seen.add(row.key);
    if (!found || !showsOneOf(row, after)) continue;
    track.at.set(row.key, now);
    if (away) track.unseen++;
  }
  // Only rows still kept: one dropped from the top that loads again comes back as older.
  if (track.seen.size > rows.length) track.seen = new Set(rows.map((row) => row.key));
  track.rows = rows;
  if (entries.length) {
    const known = new Set(entries.map((entry) => entry.id));
    known.delete(GAP_ID);
    track.known = known;
  }
}
