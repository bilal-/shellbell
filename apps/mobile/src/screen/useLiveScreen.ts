import { lineText, type PromptScreen, textScreen } from "@shellbell/protocol";
import { useMemo } from "react";

/** What the phone's own terminal last said of its screen. */
type OwnScreen = { readonly rows: readonly string[]; readonly cursorY: number };

/**
 * The terminal's screen as Chat reads it: the phone's own terminal's rows while it draws the
 * raw stream, or else the computer's snapshot. The same object until one of them changes, so
 * what is read from it, such as the agent's question, is read once and not on every draw.
 */
export function useLiveScreen<Snapshot extends PromptScreen>(
  own: OwnScreen | null,
  snapshot: Snapshot | undefined,
): {
  /** The screen, for finding what the agent asks. */
  screen: PromptScreen | Snapshot | undefined;
  /** Its rows as text, for the agent's status line and the running step's tail. */
  rows: readonly string[] | null;
} {
  return useMemo(
    () => ({
      screen: own ? textScreen(own.rows, own.cursorY) : snapshot,
      rows: own?.rows ?? snapshot?.lines.map(lineText) ?? null,
    }),
    [own, snapshot],
  );
}
