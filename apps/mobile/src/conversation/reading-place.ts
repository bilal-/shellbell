import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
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

interface OpenCards {
  readonly open: ReadingPlace["open"];
  /**
   * Notes how tall the chat is, before something in it opens or closes. What it returns, called
   * once that is laid out, keeps what is above in place: the list itself keeps what is below.
   */
  readonly holdAbove?: () => () => void;
}
export const OpenCardsContext = createContext<OpenCards | null>(null);

/**
 * Whether a card is open, remembered with the chat's reading place: a list drops the rows far off
 * screen, and the whole list goes when another session is opened. What is above the change stays
 * where it is on screen, or what is below it, for a control at its end.
 */
export function useOpen(
  key: string | undefined,
  initially = false,
): readonly [boolean, (open: boolean, keep?: "above" | "below") => void] {
  const cards = useContext(OpenCardsContext);
  const [open, setOpen] = useState(
    () => (key === undefined ? undefined : cards?.open.get(key)) ?? initially,
  );
  const settle = useRef<(() => void) | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once the change is laid out
  useLayoutEffect(() => {
    settle.current?.();
    settle.current = null;
  }, [open]);
  return [
    open,
    (next, keep = "above") => {
      settle.current = (keep === "above" && next !== open && cards?.holdAbove?.()) || null;
      if (key !== undefined) cards?.open.set(key, next);
      setOpen(next);
    },
  ];
}
