import type { ConversationRow } from "./conversation-rows";

/** Which of a chat's rows arrived live while it was open, and how many the owner hasn't seen. */
export interface Arrivals {
  /** The rows last noted, newest first; null before the first page. */
  rows: readonly ConversationRow[] | null;
  /** Every row seen so far, by key. */
  seen: Set<string>;
  /** When each row that arrived live did, so it rises in for a moment. */
  readonly at: Map<string, number>;
  /** Rows that arrived while the owner was scrolled away from the newest. */
  unseen: number;
}

export const newArrivals = (): Arrivals => ({
  rows: null,
  seen: new Set(),
  at: new Map(),
  unseen: 0,
});

/**
 * Notes the rows a chat now has, newest first. A row is an arrival when it is new and sits at
 * the newest end; the first page, and older pages loaded above, are not.
 */
export function noteArrivals(
  track: Arrivals,
  rows: readonly ConversationRow[],
  { now, away, risesFor }: { now: number; away: boolean; risesFor: number },
): void {
  if (track.rows === rows) return;
  for (const [key, at] of track.at) if (now - at > risesFor) track.at.delete(key);
  const first = track.rows === null || track.rows.length === 0;
  // The checklist is one row that moves to the newest end each time it is updated, so it says
  // nothing about where the rows already seen begin.
  const seenAt = (among: (row: ConversationRow) => boolean) =>
    rows.findIndex((row) => among(row) && track.seen.has(row.key));
  // With nothing but the checklist seen so far, it is all there is to go by.
  const beyondList = seenAt((row) => row.kind !== "checklist");
  const newest = first ? -1 : beyondList >= 0 ? beyondList : seenAt(() => true);
  rows.forEach((row, index) => {
    if (track.seen.has(row.key)) return;
    track.seen.add(row.key);
    if (first || newest < 0 || index > newest) return;
    track.at.set(row.key, now);
    if (away) track.unseen++;
  });
  // Only rows still kept: one dropped from the top that loads again comes back as older.
  if (track.seen.size > rows.length) track.seen = new Set(rows.map((row) => row.key));
  track.rows = rows;
}
