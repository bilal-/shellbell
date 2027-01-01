import type { ConversationWireEntry } from "@shellbell/protocol";

type Entry = Readonly<ConversationWireEntry>;

/**
 * Two rows the computer sent, perhaps in different generations, show the same thing. The keys that
 * pair a call with its result or a job may be new in each subscription, so only having one counts.
 */
export function sameRow(a: Entry, b: Entry): boolean {
  // Settles nearly every pair at once: lining up a long chat compares thousands.
  if (a.kind !== b.kind || a.text !== b.text || a.detail !== b.detail) return false;
  if (!a.link !== !b.link || !a.job !== !b.job) return false;
  const { id: _a, link: _aLink, job: _aJob, ...left } = a;
  const { id: _b, link: _bLink, job: _bJob, ...right } = b;
  const keys = Object.keys(left).sort();
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        JSON.stringify((left as Record<string, unknown>)[key]) ===
        JSON.stringify((right as Record<string, unknown>)[key]),
    )
  );
}

/**
 * `shown` is `held` as a first page sends a large step: its text cut short, without its detail.
 * The whole step follows as a patch, so the two are the same row.
 */
function shortenedRow(held: Entry, shown: Entry): boolean {
  if (!shown.truncated || shown.detail !== undefined || !shown.text) return false;
  const { detail: _detail, truncated: _truncated, ...rest } = held;
  const { truncated: _shown, ...short } = shown;
  return held.text.startsWith(shown.text) && sameRow({ ...rest, text: shown.text }, short);
}

/** The same row, whole or as a first page shortens it. */
const same = (held: Entry, shown: Entry) => sameRow(held, shown) || shortenedRow(held, shown);

/**
 * Where `page`, a new generation's first page of the same chat, carries on in `held`: how many
 * held rows lie `above` it, and the held row that page row `i` is, if any. Null when the two don't
 * line up. A row can have changed or moved while away, so the first few page rows are each tried
 * as the match.
 */
export function lineUp(
  held: readonly Entry[],
  page: readonly Entry[],
): { above: number; rowOf: (index: number) => Entry | undefined } | null {
  // The page reaches the newest message, so what follows a match is in it too, but for rows that
  // changed or went. A short exchange said twice, such as "continue", is no match by itself.
  const inPage = new Set(page.map((entry) => `${entry.kind}\n${entry.text}`));
  const cut = page.filter((entry) => entry.truncated);
  /** How many held rows from each one on are in the page. */
  const found = new Uint32Array(held.length + 1);
  for (let i = held.length - 1; i >= Math.max(0, held.length - page.length); i--) {
    const entry = held[i]!;
    const there =
      inPage.has(`${entry.kind}\n${entry.text}`) || cut.some((shown) => shortenedRow(entry, shown));
    found[i] = found[i + 1]! + (there ? 1 : 0);
  }
  const carriesOn = (rest: number, run: number) => {
    const left = held.length - rest;
    return left <= Math.max(4, run) || (left <= page.length && found[rest]! * 2 >= left);
  };
  let best: { run: number; first: number; at: number } | null = null;
  for (let first = 0; first < Math.min(4, page.length); first++)
    for (let at = first; at < held.length; at++) {
      // Neither longer than the best so far nor as long and further down.
      const most = Math.min(held.length - at, page.length - first);
      if (best && (most < best.run || (most === best.run && at - first <= best.at - best.first)))
        continue;
      let run = 0;
      while (
        at + run < held.length &&
        first + run < page.length &&
        same(held[at + run]!, page[first + run]!)
      )
        run++;
      // The overlap runs to the end of the held rows, or at least two rows in.
      if (!run || (at + run < held.length && (run < 2 || !carriesOn(at + run, run)))) continue;
      if (!best || run > best.run || (run === best.run && at - first > best.at - best.first))
        best = { run, first, at };
    }
  // Every held row can lie further down the page, as when loading back steps over a short chat.
  for (let first = 1; first < page.length; first++) {
    if (best && Math.min(held.length, page.length - first) < best.run) continue;
    let run = 0;
    while (run < held.length && first + run < page.length && same(held[run]!, page[first + run]!))
      run++;
    if (!run || (run < held.length && (run < 2 || !carriesOn(run, run)))) continue;
    // Of two as long this far down, the later one is the newer.
    if (!best || run > best.run || (run === best.run && best.first > best.at))
      best = { run, first, at: 0 };
  }
  if (!best) return null;
  // The plain case: the held rows' end is the page's start. Another place that looks as good,
  // as when an exchange was said again while away, can't be told from it: an older page will.
  const plain = plainOverlap(held, page);
  if (plain !== null && (best.first !== 0 || best.at !== plain)) return null;
  const { first, at } = best;
  if (first > at)
    return { above: 0, rowOf: (index) => (index < first ? undefined : held[index - first]) };
  let above = at - first;
  // Held rows that moved to the end, as a checklist does, leave the page's first row further up.
  if (first > 0 && !same(held[above]!, page[0]!))
    for (let up = above - 1; up >= Math.max(0, above - 4); up--)
      if (same(held[up]!, page[0]!)) {
        above = up;
        break;
      }
  return {
    above,
    rowOf: (index) => held[index < first ? above + index : at + index - first],
  };
}

/** Where in `held` the longest run starts that ends the held rows and begins `page`, if any. */
function plainOverlap(held: readonly Entry[], page: readonly Entry[]): number | null {
  for (let at = Math.max(0, held.length - page.length); at < held.length; at++) {
    let run = 0;
    while (at + run < held.length && same(held[at + run]!, page[run]!)) run++;
    if (at + run === held.length) return at;
  }
  return null;
}

/**
 * Kept rows with the pairing keys the computer uses now, learned from rows it sent again: a call
 * among them still finds its result, and a job its end, further down. A row that changed, or only
 * stands where another did, says nothing about keys.
 */
export function rekeyed(
  rows: readonly Entry[],
  again: readonly (readonly [Entry | undefined, Entry])[],
): readonly Entry[] {
  const keys = new Map<string, string>();
  for (const [before, now] of again) {
    if (!before || (before.link === now.link && before.job === now.job) || !same(before, now))
      continue;
    for (const part of ["link", "job"] as const) {
      const old = before[part];
      const key = now[part];
      if (old && key && old !== key) keys.set(`${part}:${old}`, key);
    }
  }
  if (!keys.size) return rows;
  return rows.map((entry) => {
    const link = entry.link && keys.get(`link:${entry.link}`);
    const job = entry.job && keys.get(`job:${entry.job}`);
    return link || job
      ? Object.freeze({ ...entry, ...(link && { link }), ...(job && { job }) })
      : entry;
  });
}
