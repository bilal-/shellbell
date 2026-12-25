import { useWindowDimensions } from "react-native";

/** From here, a line shared with a label or a button no longer has room for its own words. */
const LARGE_TEXT = 1.3;

/** How much larger than usual the system draws text; never below 1, so no control shrinks. */
export function useTextScale(): number {
  return Math.max(1, useWindowDimensions().fontScale || 1);
}

/** Whether things that sit side by side should stack to keep their words readable. */
export function useLargeText(): boolean {
  return useTextScale() >= LARGE_TEXT;
}
