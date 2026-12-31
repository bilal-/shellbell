import type { MobileStreamSnapshot, TerminalOutput } from "../net/mobile-screen-stream";

/**
 * Pauses that end by themselves, with the output then carrying on. A lost route isn't one: it
 * lasts as long as the outage, and what was kept can be searched meanwhile.
 */
const PASSING: ReadonlySet<TerminalOutput["reason"]> = new Set(["applying", "source"]);

/**
 * Whether the terminal's own output was asked for and is still on its way, so that what shows
 * meanwhile was kept from before and will be replaced. Output that has ended, or stopped until
 * the owner does something, isn't to come: what was kept is all there is.
 */
export function rawToCome({
  wanted,
  shown,
  retrying,
  stream,
}: {
  /** The screen asks for raw output, rather than snapshots. */
  wanted: boolean;
  /** Raw output or a snapshot has arrived. */
  shown: boolean;
  /** It is being asked for again: after a stall, or as snapshots where raw can't be sent. */
  retrying: boolean;
  stream: Pick<MobileStreamSnapshot, "status" | "output"> | undefined;
}): boolean {
  if (!wanted || shown) return false;
  if (retrying || !stream) return true;
  const { output } = stream;
  if (!output) return stream.status !== "closed";
  if (output.state === "ended") return false;
  if (output.state === "paused") return PASSING.has(output.reason);
  return true;
}
