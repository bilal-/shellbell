import { lineText, type PromptScreen, textAsksForSecret } from "@shellbell/protocol";

/** The cursor row's text, or `null` when the screen or cursor is unknown. */
export function cursorRowText(screen: PromptScreen | undefined): string | null {
  if (!screen || screen.cursor.y < 0) return null;
  const line = screen.lines[screen.cursor.y];
  return line ? lineText(line) : null;
}

/**
 * True when the terminal's cursor row ends with a password-like prompt. Only the live cursor row
 * counts, so a password prompt that already scrolled past does not keep offering secret input.
 */
export function cursorRowAsksForSecret(screen: PromptScreen | undefined): boolean {
  return textAsksForSecret(cursorRowText(screen));
}
