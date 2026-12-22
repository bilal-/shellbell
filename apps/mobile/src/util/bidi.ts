/**
 * Unicode's bidirectional controls: embeddings and overrides (U+202A–U+202E), isolates
 * (U+2066–U+2069) and the marks (U+200E, U+200F, U+061C). Text an agent or a program writes can
 * use them to make a label read as another address, or a command as another command.
 */
export const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** `text` without bidirectional controls, so it reads in the order it is written. */
export function withoutBidi(text: string): string {
  return text.replace(BIDI_CONTROLS, "");
}

/** Whether `text` holds any bidirectional control. */
export function hasBidi(text: string): boolean {
  return /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(text);
}
