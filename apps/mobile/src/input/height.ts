/**
 * The input bar grows with the text instead of scrolling a single line out of sight, so a wrapped
 * command stays readable while it is being typed. It stops at three lines: past that the input
 * starts eating the terminal it exists to type into, which on a phone is most of the screen.
 *
 * `INPUT_MIN_HEIGHT` is the height the bar had when it could not grow at all, so a collapsed
 * input is pixel-identical to before.
 */
export const INPUT_LINE_HEIGHT = 20;
export const INPUT_MIN_HEIGHT = 40;
export const INPUT_MAX_HEIGHT = INPUT_MIN_HEIGHT + 2 * INPUT_LINE_HEIGHT;

/** One line's height at the system's text size: the line grows, the padding around it doesn't. */
export function inputMinHeight(textScale = 1): number {
  return Math.round(INPUT_MIN_HEIGHT + INPUT_LINE_HEIGHT * (textScale - 1));
}

/**
 * Clamps a measured content height into that range. Non-positive measurements are treated as the
 * collapsed height: `onContentSizeChange` can report 0 before the first real layout pass, and
 * honouring it would collapse the bar for a frame.
 */
export function clampInputHeight(contentHeight: number, textScale = 1): number {
  const min = inputMinHeight(textScale);
  if (!(contentHeight > 0)) return min;
  return Math.min(
    Math.max(contentHeight, min),
    Math.round(min + 2 * INPUT_LINE_HEIGHT * textScale),
  );
}
