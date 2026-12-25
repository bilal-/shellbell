import { useWindowDimensions } from "react-native";
import { useUiStore } from "../store/computers";

/** The session list beside an open session, on a tablet or an unfolded phone. */
export const SIDEBAR_WIDTH = 320;
/** Below this the two do not fit; a phone on its side is wide enough but too short. */
export const SPLIT_MIN_WIDTH = 640;
export const SPLIT_MIN_HEIGHT = 500;
/** From this width the list shows unless the owner hid it; narrower, only when asked for. */
export const SPLIT_AUTO_WIDTH = 800;

export interface SplitView {
  /** The window has room for both, so the session offers to show or hide the list. */
  available: boolean;
  /** The list is beside the session now. */
  split: boolean;
}

/** `chosen` is the owner's own pick, or null when they have made none. */
export function splitView(
  window: { width: number; height: number },
  chosen: boolean | null,
): SplitView {
  const available = window.width >= SPLIT_MIN_WIDTH && window.height >= SPLIT_MIN_HEIGHT;
  return { available, split: available && (chosen ?? window.width >= SPLIT_AUTO_WIDTH) };
}

export function useSplitView(): SplitView & {
  toggle: () => void;
  /** The part of the window an open session has to itself. */
  detail: { width: number; height: number };
} {
  const window = useWindowDimensions();
  const chosen = useUiStore((s) => s.sidebar);
  const { available, split } = splitView(window, chosen);
  return {
    available,
    split,
    toggle: () => useUiStore.getState().setSidebar(!split),
    detail: { width: window.width - (split ? SIDEBAR_WIDTH : 0), height: window.height },
  };
}
