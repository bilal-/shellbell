import { createContext, useContext, useState } from "react";
import type { ConversationRow } from "./conversation-rows";

/** Where the owner is in a chat's list, so a list made again opens at the same place. */
export interface ReadingPlace {
  /** How far up from the newest row, in points. */
  offset: number;
  /** How many rows, newest first, reach the top of the screen. */
  depth: number;
  /** The rows last built: work rows made again from them keep their keys. */
  built?: ConversationRow[];
  /** What the owner opened or closed, by `useOpen`'s key. */
  readonly open: Map<string, boolean>;
}

/** The most rows drawn at once to open a list part way up. Any deeper, and it opens at the end. */
const MAX_DEPTH = 150;
/** Drawn beyond the screen's top, so rows a little taller than before still fill it. */
const SPARE_ROWS = 4;

export const newReadingPlace = (): ReadingPlace => ({ offset: 0, depth: 0, open: new Map() });

/** How a list of `rows` rows opens at `place`, or null to open at the newest row. */
export function openingAt(
  place: Readonly<ReadingPlace>,
  rows: number,
): { readonly offset: number; readonly draw: number } | null {
  if (place.offset <= 0 || place.depth <= 0 || place.depth > Math.min(rows, MAX_DEPTH)) return null;
  return { offset: place.offset, draw: place.depth + SPARE_ROWS };
}

export const OpenCardsContext = createContext<ReadingPlace["open"] | null>(null);

/**
 * Whether a card is open, remembered with the chat's reading place: a list drops the rows far off
 * screen, and the whole list goes when another session is opened.
 */
export function useOpen(
  key: string | undefined,
  initially = false,
): readonly [boolean, (open: boolean) => void] {
  const cards = useContext(OpenCardsContext);
  const [open, setOpen] = useState(
    () => (key === undefined ? undefined : cards?.get(key)) ?? initially,
  );
  return [
    open,
    (next) => {
      if (key !== undefined) cards?.set(key, next);
      setOpen(next);
    },
  ];
}
