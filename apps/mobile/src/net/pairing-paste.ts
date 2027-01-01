/** A pairing code is a few hundred characters; a clipboard can hold a book. */
export const PASTE_MAX_CHARS = 4096;

export const NOT_A_PASTED_CODE =
  "The clipboard doesn't hold a Shellbell pairing code. Copy the code on your computer, then paste again.";

/**
 * Clipboard text as the pairing code it may be, or null when it can't be one. A code copied
 * from a terminal can come with the line breaks, and the indent after them, where the terminal
 * wrapped it; those are taken out, as a code has none of its own.
 */
export function pastedPairingCode(raw: string): string | null {
  if (raw.length > PASTE_MAX_CHARS) return null;
  const code = raw.trim().replace(/[ \t]*[\r\n]+[ \t]*/g, "");
  return code || null;
}
