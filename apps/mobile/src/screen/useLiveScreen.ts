import { lineText, type PromptScreen, textScreen } from "@shellbell/protocol";
import { useMemo, useState } from "react";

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
  /**
   * The last snapshot from before the raw stream, which stands in while the terminal starts.
   * Once the terminal has read its own screen it is out of date, and isn't gone back to if the
   * terminal stops: an old question shown again could be answered.
   */
  kept?: Snapshot,
): {
  /** The screen, for finding what the agent asks. */
  screen: PromptScreen | Snapshot | undefined;
  /** Its rows as text, for the agent's status line and the running step's tail. */
  rows: readonly string[] | null;
} {
  const [passed, setPassed] = useState<Snapshot | undefined>();
  if (own && kept && passed !== kept) setPassed(kept);
  const computers = snapshot ?? (kept === passed ? undefined : kept);
  return useMemo(
    () => ({
      screen: own ? textScreen(own.rows, own.cursorY) : computers,
      rows: own?.rows ?? computers?.lines.map(lineText) ?? null,
    }),
    [own, computers],
  );
}
