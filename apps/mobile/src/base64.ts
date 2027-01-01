/** Bytes turned to characters at once: as many as a call may safely take as arguments. */
const RUN = 8192;
/** Bytes encoded at once: a multiple of three, so each part's base64 stands alone. */
const PART = 3 * 64 * RUN;

/**
 * Standard base64: for a `data:` address, a page that takes a file in pieces, and the terminal's
 * bytes on their way to its page. The engine's own
 * encoder does the work, on a string of one character a byte: several times faster than
 * encoding here, which matters on the one thread everything else waits for. In parts, so a
 * 10 MB picture never has a second copy of itself as characters.
 */
export function base64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let from = 0; from < bytes.length; from += PART) {
    const end = Math.min(bytes.length, from + PART);
    const runs: string[] = [];
    for (let at = from; at < end; at += RUN)
      runs.push(
        String.fromCharCode.apply(
          null,
          bytes.subarray(at, Math.min(end, at + RUN)) as unknown as number[],
        ),
      );
    parts.push(btoa(runs.join("")));
  }
  return parts.join("");
}
